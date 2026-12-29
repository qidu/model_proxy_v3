/**
 * Main router and middleware for Claude Proxy v3
 *
 * Handles dynamic routing to target APIs and converts between Claude and OpenAI formats.
 * Also supports Gemini API bypass mode for direct Gemini API access.
 */

import { Env } from './types/shared.js';
import { tmpdir } from 'os';
import { join } from 'path';
import { extractAuthHeaders, transformAuthHeadersForUpstream, formatApiKeyForUpstream, parseDynamicRoute, isHostAllowed, getHandlerType, buildTargetUrl, buildUpstreamUrl, sanitizeUpstreamResponseHeaders, getSidecarForwardedHeaders } from './utils/routing.js';
import { extractRawCredential } from './utils/auth-headers.js';
import { hasBetaFeature, validateBetaFeatures } from './utils/beta-features.js';
import { createErrorResponse, createEndpointErrorResponse, createResponsesErrorResponse, OverLimitError, ClaudeProxyError, ResponsesApiError, classifyTransportError, extractUpstreamMessage } from './utils/errors.js';
import { wrapSseStreamWithKeepAlive } from './utils/sse-keepalive.js';
import { createLogger, type Logger } from './utils/logger.js';
import { createTrajectoryRequest, recordTrajectoryResponse, resolveTrajectorySessionId, type TrajectoryRequestContext } from './utils/trajectory.js';
import { handleModelsRequest, getModelCount, handleAnthropicModelsDiscovery, isAnthropicModelDiscoveryEnabled, isAnthropicModelId, toAnthropicModel } from './handlers/models.js';
import { handleTokenCountingRequest } from './handlers/token-counting.js';
import { handleMessagesRequest } from './handlers/messages.js';
import { handleResponsesRequest, handleResponsesCompactRequest, handleResponsesInputTokensRequest, handleResponsesRetrievalRequest } from './handlers/responses.js';
import { handleGeminiRequest, handleGeminiRequestForMessages, handleGeminiInteractionsForMessages, handleGeminiInteractionsGenerateContentRequest, handleNativeInteractionsRequest } from './handlers/gemini.js';
import { handleOpenAIRequest } from './handlers/openai.js';
import { handleClaudeRequest } from './handlers/claude.js';
import { handleEmbeddingsRequest } from './handlers/embeddings.js';
import { handleDecisionRequest } from './handlers/decision.js';
import { handleChatCompletionsPassthrough } from './handlers/chat-completions.js';
import { handlePassthroughRequest, PASSTHROUGH_PREFIX } from './handlers/passthrough.js';
import {
  handleDashboardAgentStats,
  handleDashboardAddScheduleAlias,
  handleDashboardGetConfig,
  handleDashboardGlobalTokenLimit,
  handleDashboardModelStats,
  handleDashboardModelQuota,
  handleDashboardPage,
  handleDashboardPutConfig,
  handleDashboardRemoveScheduleAlias,
  handleDashboardRemoveScheduleTarget,
  handleDashboardRequestStats,
  handleDashboardTestModel,
  handleDashboardToggleToolBlock,
  handleDashboardToolBlocklist,
  handleDashboardUpsertModelTarget,
  handleDashboardUpsertScheduleTarget,
} from './handlers/dashboard.js';
import { loadProxyConfig, clearProxyConfigCache, dumpProxyConfigToml, getConfiguredModelIds, getModelRouteConfig, getCompositeRouteCandidates, getCompositeAliasMode, resolveFusionPlan, resolveCoordinatorPlan, FusionPlan, ModelRouteConfig, ProxyConfig, CompositeRouteCandidate, CompositeTargetConfig, parseHumanTokenLimit, getAllowedHostsFromConfig, resolveScheduleTarget, getDefaultUpstreamConfig, resolveCompositeWithDecision, DecisionRequestContext, resolveAgentRoutingConfig } from './utils/config-loader.js';
import { wrapResponseOnBodyEnd, parseAgentSignals, reorderCandidatesForAgentSignals, getAgentModelHistory, recordAgentSignalSamples, recordAgentModelOutcome, noteAgentRoutingRuleHit, agentKeyOf, type AgentSignals } from './utils/agent-signals.js';
import { parseAuthTargets, hasRequiredProtocolVersion, validateDescriptorEntries, dedupeAndCap, descriptorToRoute, outcomeFromResponse, outcomeFromError, isRetryableOutcome, DEFAULT_MAX_TARGETS, DEFAULT_MAX_TARGET_RETRIES, RemoteTargetDescriptor, AttemptOutcome } from './utils/target-retry.js';
import { detectCoordinatorStage } from './utils/coordinator.js';
import { type EmbeddingUpstreamMode } from './utils/upstream-modes.js';
import {
  extractToolNamesFromBody,
  extractToolRequestCharLengthsFromBody,
  extractToolNamesFromResponsePayload,
  extractUsageFromResponsePayload,
  extractUserAgentPrefix,
  resolveAgentName,
  type ResolvedAgent,
  createResponseToolTrackingTransformStream,
  recordAgentStat,
  recordModelStat,
  recordToolRequestChars,
  recordUpstreamResponseToolNames,
  recordModelFailedRequest,
  recordModelUsage,
  recordRequestEndpoint,
  recordRequestTiming,
  recordModelTiming,
  recordResponseStatusCodeFromUpstream,
  recordResponseStatusCodeToEndpoint,
  recordResponseUpstream,
  createUsageTrackingTransformStream,
  areModeFlagsEnabled,
  getCompositeAliasTokenUsage,
  recordCompositeTokenUsage,
  compositeAliasStates,
  updateCompositeAliasReverseMap,
  setCompositeLimit,
  clearCompositeLimit,
  parseWindowSpec,
  getWindowCutoff,
  setWeekStartDay,
  incrementActiveRequests,
  attachActiveRequestRelease,
  getTokensInWindow,
  getTokensInWindowSince,
  recordPrivacyKeysDetected,
} from './utils/dashboard-stats.js';
import { attachStreamFailureReporter } from './utils/stream-failure.js';
import { ThinkingConversionOptions } from './converters/claude-to-openai.js';
import {
  getPrivacyFilterConfig,
  redactBody,
  restoreText,
  createRestoreTransformStream,
  PiiMapping,
} from './utils/privacy-filter.js';
import { getKompressConfig, shouldCompressPath, compressBody } from './utils/kompress.js';
import { eraseBlockedTools } from './utils/tool-blocklist.js';
import { judgeTools } from './utils/tool-judge-sidecar.js';
import { buildModelUsageRecordPayload, recordModelUsageToRemote } from './utils/model-usage-recorder.js';
import { runHook, applyWriteoutBody, pipeEventTransformer, formatTransformsDebug, type HookContext } from './utils/request-transform.js';
import { extractInlineBlobs, rehydrateInlineBlobs, releaseExtractedBlobs, type InlineExtraction } from './utils/blob-refs.js';
import { buildAuthProjection } from './utils/auth-projection.js';
import { uploadBlobsForAuth } from './utils/external-upload.js';
import { getSpoolConfig } from './utils/spool.js';
import { streamResponseEvents } from './utils/spool-events.js';
import { attachIngressSpool, receiveIngressBody, readIngressSpoolText, type IngressSpool } from './utils/spool-ingress.js';
import { admitMaterialization, admitResponseMaterialization, type AdmissionLease } from './utils/spool-admission.js';
import { createJsonEgressBody, createTextEgressBody } from './utils/spool-json.js';
import { consumeResponseText, receiveJsonResponse, receiveResponseBody, withResponseText } from './utils/spool-response.js';

let hasLoggedUpstreamConfig = false;

const compositeEffectiveShares = new Map<string, number>();

function getConfiguredCompositeShare(targetConfig: CompositeTargetConfig): number {
  return typeof targetConfig.share === 'number' && targetConfig.share > 0 ? targetConfig.share : 1;
}

function compositeShareKey(alias: string, targetModel: string): string {
  return `${alias}\u0000${targetModel}`;
}

export function getEffectiveCompositeShare(alias: string, targetModel: string, configuredShare: number): number {
  return compositeEffectiveShares.get(compositeShareKey(alias, targetModel)) ?? configuredShare;
}

export function decayEffectiveCompositeShare(alias: string, targetModel: string, configuredShare: number): { previous: number; next: number; floor: number } {
  const normalizedShare = configuredShare > 0 ? configuredShare : 1;
  const previous = getEffectiveCompositeShare(alias, targetModel, normalizedShare);
  const floor = normalizedShare / 10;
  const next = Math.max(floor, previous / 2);
  compositeEffectiveShares.set(compositeShareKey(alias, targetModel), next);
  return { previous, next, floor };
}

export function recoverEffectiveCompositeShare(alias: string, targetModel: string, configuredShare: number): { previous: number; next: number; cap: number } {
  const normalizedShare = configuredShare > 0 ? configuredShare : 1;
  const previous = getEffectiveCompositeShare(alias, targetModel, normalizedShare);
  const next = Math.min(normalizedShare, previous * 2);
  if (next !== previous) {
    compositeEffectiveShares.set(compositeShareKey(alias, targetModel), next);
  }
  return { previous, next, cap: normalizedShare };
}

export function resetEffectiveCompositeSharesForTest(): void {
  compositeEffectiveShares.clear();
}

export function selectWeightedCompositeCandidate<T>(candidates: T[], getWeight: (candidate: T) => number): T | undefined {
  const totalWeight = candidates.reduce((sum, candidate) => sum + Math.max(0, getWeight(candidate)), 0);
  if (totalWeight <= 0) return candidates[0];

  let remaining = Math.random() * totalWeight;
  for (const candidate of candidates) {
    remaining -= Math.max(0, getWeight(candidate));
    if (remaining <= 0) return candidate;
  }
  return candidates[candidates.length - 1];
}

function orderCompositeCandidatesForRuntimeShare(alias: string, candidates: CompositeRouteCandidate[]): CompositeRouteCandidate[] {
  const primary = candidates.find(candidate => candidate.targetConfig.primary);
  if (primary) {
    const configuredShare = getConfiguredCompositeShare(primary.targetConfig);
    const effectiveShare = getEffectiveCompositeShare(alias, primary.modelName, configuredShare);
    if (effectiveShare >= configuredShare) return candidates;

    const first = selectWeightedCompositeCandidate(candidates, candidate =>
      candidate === primary ? effectiveShare : getConfiguredCompositeShare(candidate.targetConfig)
    );
    return first ? [first, ...candidates.filter(candidate => candidate !== first)] : candidates;
  }

  // Fallback-only alias: candidates are pre-sorted by fallback number ascending.
  // If any fallback target has decayed, reorder using weighted selection among
  // fallback-numbered candidates so a degraded first-fallback can be skipped.
  const fallbackCandidates = candidates.filter(candidate =>
    typeof candidate.targetConfig.fallback === 'number' && candidate.targetConfig.fallback > 0
  );
  if (fallbackCandidates.length < 2) return candidates;

  const anyDecayed = fallbackCandidates.some(candidate => {
    const configured = getConfiguredCompositeShare(candidate.targetConfig);
    return getEffectiveCompositeShare(alias, candidate.modelName, configured) < configured;
  });
  if (!anyDecayed) return candidates;

  const first = selectWeightedCompositeCandidate(fallbackCandidates, candidate => {
    const configured = getConfiguredCompositeShare(candidate.targetConfig);
    return getEffectiveCompositeShare(alias, candidate.modelName, configured);
  });
  if (!first) return candidates;
  const rest = candidates.filter(candidate => candidate !== first);
  return [first, ...rest];
}

/**
 * Generate a unique request ID using a cryptographically secure source.
 * Format: req_<unix_ms>_<uuid>
 *
 * Uses crypto.randomUUID(), which is available in:
 *   - Cloudflare Workers
 *   - Node.js >=19 (global Web Crypto)
 *   - Modern browsers
 */
function generateRequestId(): string {
  return `req_${Date.now()}_${crypto.randomUUID()}`;
}

/**
 * Restore PII sentinels back to their original values in a client-facing
 * response. Handles JSON (buffered) and text/event-stream (transform) bodies.
 * Returns the response unchanged when the mapping is empty.
 *
 * The buffered branches read the body through {@link withResponseText}: §5.7
 * forbids an unbounded whole-body read, so above `threshold_bytes` the bytes
 * live on this response's spill while they are received, `max_response_bytes`
 * caps the body, and §5.9's budget covers the text the restore materializes.
 * A cap breach or a §5.9 refusal propagates to the caller's error mapping, so a
 * body the proxy refused to read is never restored from a partial copy (rule #8).
 */
async function restorePrivacyResponse(
  response: Response,
  mapping: PiiMapping,
  requestId: string,
  logger: Logger,
  signal?: AbortSignal,
): Promise<Response> {
  if (Object.keys(mapping).length === 0) return response;
  const contentType = response.headers.get('content-type') || '';
  const sentinelKeys = Object.keys(mapping);
  logger.debug(requestId, `[PII-RESTORE] mapping size=${sentinelKeys.length}, content-type=${contentType || '-'}, sentinels=${JSON.stringify(sentinelKeys)}`);

  if (contentType.includes('text/event-stream') && response.body) {
    logger.debug(requestId, `[PII-RESTORE] streaming restore via transform stream`);
    return new Response(response.body.pipeThrough(createRestoreTransformStream(mapping)), {
      status: response.status,
      statusText: response.statusText,
      headers: sanitizeUpstreamResponseHeaders(response),
    });
  }

  // JSON, and every other content-type (text/plain, text/html, empty, …), is
  // restored from the whole body text. §5.7: one bounded receive instead of
  // `response.text()` — the restore runs inside that receive's lease, and the
  // spill is released before the restored text is handed to `new Response`.
  const isJson = contentType.includes('application/json');
  if (isJson || response.body) {
    const restored = await withResponseText(response, requestId, logger, '(privacy restore)', (text) => {
      const value = restoreText(text, mapping);
      logger.debug(requestId, `[PII-RESTORE] ${isJson ? 'json' : 'text'} restore: body ${text.length} -> ${value.length} chars`);
      return value;
    }, signal);
    // restored text length differs from the redacted body; and the upstream
    // body has already been decompressed by the receive, so content-encoding no
    // longer matches. Strip both via sanitizeUpstreamResponseHeaders.
    return new Response(restored, {
      status: response.status,
      statusText: response.statusText,
      headers: sanitizeUpstreamResponseHeaders(response),
    });
  }

  return response;
}

/**
 * Get CORS origin based on environment configuration
 */
function getCorsOrigin(request: Request, env: Env): string {
  const requestOrigin = request.headers.get('origin');
  const isLocalhostOrigin = requestOrigin === 'http://localhost' ||
    requestOrigin === 'https://localhost' ||
    requestOrigin?.startsWith('http://localhost:') ||
    requestOrigin?.startsWith('https://localhost:') ||
    requestOrigin === 'http://127.0.0.1' ||
    requestOrigin === 'https://127.0.0.1' ||
    requestOrigin?.startsWith('http://127.0.0.1:') ||
    requestOrigin?.startsWith('https://127.0.0.1:');

  // Always allow localhost origins for local dashboard/API usage.
  if (isLocalhostOrigin && requestOrigin) {
    return requestOrigin;
  }

  // Development mode: allow all origins
  if (env.DEV_MODE === 'true' || env.DEV_MODE === '1') {
    return '*';
  }

  // Check if allowed origins are configured
  const allowedOrigins = env.ALLOWED_ORIGINS;
  if (!allowedOrigins) {
    // No configuration - be restrictive in production
    if (requestOrigin) {
      // In production without ALLOWED_ORIGINS, only allow the request's origin
      // This is a safe middle ground
      return requestOrigin;
    }
    return 'null'; // No origin header (e.g., curl requests)
  }

  // Parse allowed origins list
  const allowedList = (allowedOrigins as string).split(',').map((o: string) => o.trim());

  // If wildcard is in the list, allow all
  if (allowedList.includes('*')) {
    return '*';
  }

  // Check if request origin is in the allowed list
  if (requestOrigin && allowedList.includes(requestOrigin)) {
    return requestOrigin;
  }

  // Origin not allowed - return first allowed origin (or null for same-origin requests)
  return allowedList[0] || 'null';
}

/**
 * Get CORS headers configuration
 */
function getCorsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = getCorsOrigin(request, env);

  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, DELETE',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, x-goog-api-key, anthropic-beta',
    'Access-Control-Max-Age': '0',
  };
}

/**
 * Apply CORS headers to response
 */
function applyCorsHeaders(response: Response, request: Request, env: Env): Response {
  const newHeaders = sanitizeUpstreamResponseHeaders(response);
  const corsHeaders = getCorsHeaders(request, env);

  for (const [key, value] of Object.entries(corsHeaders)) {
    newHeaders.set(key, value);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

function getRawEndpointUserKey(authHeaders: Record<string, string>): string {
  return extractRawCredential(authHeaders, 'authorization-first') ?? '';
}

function validateDashboardApiAuth(request: Request, proxyConfig: ProxyConfig): Response | null {
  const dashboardApiKey = proxyConfig.dashboard?.api_key?.trim();
  if (!dashboardApiKey) {
    return null;
  }

  const authHeader = request.headers.get('authorization') || '';
  if (authHeader !== `Bearer ${dashboardApiKey}`) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return null;
}

/**
 * Handle OPTIONS requests for CORS preflight
 */
function handleOptionsRequest(request: Request, env: Env): Response {
  const corsHeaders = getCorsHeaders(request, env);

  return new Response(null, {
    status: 204,
    headers: corsHeaders,
  });
}

/**
 * Check if URL uses dynamic routing (starts with /http/ or /https/)
 */
function isDynamicRoute(path: string): boolean {
  return path.startsWith('/http/') || path.startsWith('/https/');
}

/**
 * Check if dynamic routing is enabled (opt-in via ENABLE_DYNAMIC_ROUTING).
 * Disabled by default: a dynamic path is rejected rather than reinterpreted.
 */
function isDynamicRoutingEnabled(env: Env): boolean {
  return env.ENABLE_DYNAMIC_ROUTING === 'true' || env.ENABLE_DYNAMIC_ROUTING === '1';
}

/**
 * Handler types the shared routing table can produce. Mirrors the union declared
 * by `parseFixedRoute` and by `RouteAttempt['handlerType']`.
 */
type UpstreamHandlerType =
  | 'messages' | 'interactions' | 'generateContent' | 'token-counting'
  | 'responses' | 'responses-compact' | 'responses-input-tokens' | 'chat-completions';

/** Endpoint family a resolved target belongs to. */
type UpstreamTargetKind =
  | 'messages' | 'interactions' | 'count-tokens' | 'generate-content'
  | 'chat-completions' | 'responses' | 'responses-input-tokens' | 'responses-compact';

/** `targetEndpoint` labels reported by `parseFixedRoute`, keyed by resolved kind. */
const FIXED_ROUTE_ENDPOINTS: Record<UpstreamTargetKind, string> = {
  messages: 'v1/messages',
  interactions: 'v1/interactions',
  'count-tokens': 'v1beta/models/countTokens',
  'generate-content': 'v1beta/models/generateContent',
  'chat-completions': 'v1/chat/completions',
  responses: 'v1/responses',
  'responses-input-tokens': 'v1/responses/input_tokens',
  'responses-compact': 'v1/responses/compact',
};

/**
 * Two routing dialects share the table below:
 *
 * - `fixed-route`: `[models.default]` routing (parseFixedRoute).
 * - `model-route`: the per-model builders — composite candidates, fusion, the
 *   remote auth-target ladder and the /v1/chat/completions model passthrough.
 *
 * They disagree on five paths, each marked "dialect difference" below:
 * /v1/messages+gemini, /v1/interactions+gemini, the :countTokens handler type,
 * /v1/chat/completions with a native mode, and whether the Gemini version prefix
 * honours GEMINI_API_VERSION. This helper removes the duplicated dispatch; it
 * deliberately does NOT reconcile those differences — every call site keeps the
 * behaviour it had before.
 */
type RouteDialect = 'fixed-route' | 'model-route';

interface ResolveUpstreamTargetInput {
  path: string;
  baseUrl: string;
  upstreamMode: string;
  dialect: RouteDialect;
  /** Gemini version prefix, i.e. `env.GEMINI_API_VERSION || 'v1beta'`. */
  geminiApiVersion: string;
  /** Model id embedded in path-style Gemini URLs (fixed routes read it from the path, model routes pass the resolved alias). */
  pathModel?: string;
  /** `body.stream === true`. Model-route dialect only. */
  bodyStream?: boolean;
  /** Explicit streaming override. Model-route dialect only. */
  forceStream?: boolean;
}

interface ResolvedUpstreamTarget {
  kind: UpstreamTargetKind;
  targetUrl: string;
  handlerType: UpstreamHandlerType;
  upstreamMode?: string;
  forceStreaming?: boolean;
}

/**
 * Resolve `(path, upstream_mode) → targetUrl / handlerType / upstreamMode / forceStreaming`.
 * Returns `undefined` for paths whose target does not depend on the upstream mode
 * (/v1/models, /v1/embeddings, /v1/messages/count_tokens) — callers keep those.
 */
function resolveUpstreamTarget(input: ResolveUpstreamTargetInput): ResolvedUpstreamTarget | undefined {
  const { path, baseUrl, upstreamMode, geminiApiVersion, dialect } = input;
  const fixed = dialect === 'fixed-route';
  const upstreamUrl = (suffix: string) => buildUpstreamUrl(baseUrl, suffix);
  const isAnthropic = upstreamMode === 'anthropic-messages';
  // 'open-responses' (Open Responses spec) shares the openai-responses wire
  // format, so it canonicalizes to 'openai-responses' in every return below.
  const isResponses = upstreamMode === 'openai-responses' || upstreamMode === 'open-responses';
  const isGemini = upstreamMode === 'gemini-generatecontent' || upstreamMode === 'gemini-interactions';
  const isModelPath = path.startsWith('/v1beta/models/') || path.startsWith('/v1/models/');
  const isStreamEndpoint = path.includes(':streamGenerateContent');
  const model = input.pathModel ? encodeURIComponent(input.pathModel) : '';

  // Path-style Gemini model URL. The model-route dialect always addresses v1beta
  // (the env override is not honoured there); the fixed-route dialect uses it
  // except on /v1/messages — see the dialect differences below.
  const geminiModelUrl = (action: string): string => {
    if (!model) {
      throw new Error(`Gemini routing for ${path} requires a model id`);
    }
    return upstreamUrl(`${fixed ? geminiApiVersion : 'v1beta'}/models/${model}:${action}`);
  };
  const geminiStreamingAction = input.bodyStream === true ? 'streamGenerateContent?alt=sse' : 'generateContent';

  // 1. /v1/messages → multiple upstream modes
  if (path === '/v1/messages' || path.startsWith('/v1/messages?')) {
    if (isAnthropic) {
      // Native Claude API
      return { kind: 'messages', targetUrl: upstreamUrl('v1/messages'), handlerType: 'messages', upstreamMode: 'anthropic-messages' };
    }
    if (isGemini) {
      // Native Gemini API - not typically used for /v1/messages but supported
      // Dialect difference: a fixed route has no model id for this path and
      // addresses the Gemini collection endpoint instead of a model.
      return {
        kind: 'messages',
        targetUrl: upstreamMode === 'gemini-interactions'
          ? upstreamUrl(`${fixed ? geminiApiVersion : 'v1beta'}/interactions`)
          : fixed ? upstreamUrl('v1beta/models') : geminiModelUrl(geminiStreamingAction),
        handlerType: 'messages',
        upstreamMode,
      };
    }
    if (isResponses) {
      // OpenAI Responses API upstream
      return { kind: 'messages', targetUrl: upstreamUrl('v1/responses'), handlerType: 'messages', upstreamMode: 'openai-responses' };
    }
    // OpenAI-compatible upstream
    return { kind: 'messages', targetUrl: upstreamUrl('v1/chat/completions'), handlerType: 'messages', upstreamMode: 'openai-completions' };
  }

  // 2. /v1/interactions → multiple upstream modes
  if (path === '/v1/interactions' || path.startsWith('/v1/interactions?')) {
    if (isGemini) {
      return {
        kind: 'interactions',
        targetUrl: upstreamMode === 'gemini-interactions'
          ? upstreamUrl(`${fixed ? geminiApiVersion : 'v1beta'}/interactions`)
          : fixed ? upstreamUrl(geminiApiVersion) : geminiModelUrl(geminiStreamingAction),
        handlerType: 'interactions',
        upstreamMode,
      };
    }
    if (isAnthropic) {
      return { kind: 'interactions', targetUrl: upstreamUrl('v1/messages'), handlerType: 'interactions', upstreamMode: 'anthropic-messages' };
    }
    if (isResponses) {
      return { kind: 'interactions', targetUrl: upstreamUrl('v1/responses'), handlerType: 'interactions', upstreamMode: 'openai-responses' };
    }
    // OpenAI-compatible upstream
    return { kind: 'interactions', targetUrl: upstreamUrl('v1/chat/completions'), handlerType: 'interactions', upstreamMode: 'openai-completions' };
  }

  // 3. /v1beta/models/{model}:countTokens → forward to Gemini upstream
  if (isModelPath && path.includes(':countTokens')) {
    if (isGemini) {
      return { kind: 'count-tokens', targetUrl: geminiModelUrl('countTokens'), handlerType: 'generateContent', upstreamMode };
    }
    // Bridge non-Gemini routes through the Claude-style token-counting endpoint.
    // Dialect difference: a fixed route reports the handler as token-counting.
    return {
      kind: 'count-tokens',
      targetUrl: upstreamUrl('v1/messages/count_tokens'),
      handlerType: fixed ? 'token-counting' : 'generateContent',
      upstreamMode: 'openai-completions',
    };
  }

  // 4. /v1beta/models/{model}:generateContent or :streamGenerateContent → multiple upstream modes
  // Also support /v1/models/{model}:generateContent (some Gemini APIs use v1 instead of v1beta)
  if (isModelPath && (path.includes(':generateContent') || path.includes(':streamGenerateContent'))) {
    const streaming = input.forceStream ?? isStreamEndpoint;
    if (isGemini) {
      // Native Gemini - pass through the exact endpoint
      const endpoint = isStreamEndpoint ? 'streamGenerateContent' : 'generateContent';
      // Preserve query string if present, or add ?alt=sse for streamGenerateContent
      let queryString = path.includes('?') ? path.substring(path.indexOf('?')) : '';
      if (isStreamEndpoint && !queryString.includes('alt=sse')) {
        queryString = queryString ? `${queryString}&alt=sse` : '?alt=sse';
      }
      return {
        kind: 'generate-content',
        targetUrl: upstreamMode === 'gemini-interactions'
          ? upstreamUrl(`${fixed ? geminiApiVersion : 'v1beta'}/interactions`)
          : geminiModelUrl(`${endpoint}${queryString}`),
        handlerType: 'generateContent',
        upstreamMode,
      };
    }
    // Through openai-completions transforming: the handler converts the
    // generateContent body → openai-completions → the configured mode.
    if (isAnthropic) {
      return { kind: 'generate-content', targetUrl: upstreamUrl('v1/messages'), handlerType: 'generateContent', upstreamMode: 'anthropic-messages', forceStreaming: streaming };
    }
    if (isResponses) {
      return { kind: 'generate-content', targetUrl: upstreamUrl('v1/responses'), handlerType: 'generateContent', upstreamMode: 'openai-responses', forceStreaming: streaming };
    }
    // OpenAI-compatible upstream
    return { kind: 'generate-content', targetUrl: upstreamUrl('v1/chat/completions'), handlerType: 'generateContent', upstreamMode: 'openai-completions', forceStreaming: streaming };
  }

  // 5. /v1/chat/completions
  if (path === '/v1/chat/completions' || path.startsWith('/v1/chat/completions?')) {
    if (isResponses) {
      return { kind: 'chat-completions', targetUrl: upstreamUrl('v1/responses'), handlerType: 'chat-completions', upstreamMode: 'openai-responses' };
    }
    // Dialect difference: a fixed route forwards anthropic/gemini modes to
    // openai-completions instead of building a native target.
    if (!fixed && isAnthropic) {
      return { kind: 'chat-completions', targetUrl: upstreamUrl('v1/messages'), handlerType: 'chat-completions', upstreamMode: 'anthropic-messages' };
    }
    if (!fixed && isGemini) {
      return upstreamMode === 'gemini-interactions'
        ? { kind: 'chat-completions', targetUrl: upstreamUrl('v1beta/interactions'), handlerType: 'chat-completions', upstreamMode }
        : { kind: 'chat-completions', targetUrl: geminiModelUrl('generateContent'), handlerType: 'chat-completions', upstreamMode };
    }
    return { kind: 'chat-completions', targetUrl: upstreamUrl('v1/chat/completions'), handlerType: 'chat-completions', upstreamMode: 'openai-completions' };
  }

  // 6. /v1/responses/input_tokens → count input tokens
  if (path === '/v1/responses/input_tokens' || path.startsWith('/v1/responses/input_tokens?')) {
    if (isResponses) {
      return { kind: 'responses-input-tokens', targetUrl: upstreamUrl('v1/responses/input_tokens'), handlerType: 'responses-input-tokens', upstreamMode: 'openai-responses' };
    }
    return { kind: 'responses-input-tokens', targetUrl: upstreamUrl('v1/chat/completions'), handlerType: 'responses-input-tokens', upstreamMode: 'openai-completions' };
  }

  // 7. /v1/responses/compact → compact a conversation
  if (path === '/v1/responses/compact' || path.startsWith('/v1/responses/compact?')) {
    if (isResponses) {
      return { kind: 'responses-compact', targetUrl: upstreamUrl('v1/responses/compact'), handlerType: 'responses-compact', upstreamMode: 'openai-responses' };
    }
    return { kind: 'responses-compact', targetUrl: upstreamUrl('v1/chat/completions'), handlerType: 'responses-compact', upstreamMode: 'openai-completions' };
  }

  // 8. /v1/responses → multiple upstream modes
  if (path === '/v1/responses' || path.startsWith('/v1/responses?')) {
    if (isResponses) {
      // Pass through to OpenAI Responses API
      return { kind: 'responses', targetUrl: upstreamUrl('v1/responses'), handlerType: 'responses', upstreamMode: 'openai-responses' };
    }
    if (isAnthropic) {
      // Convert Responses API to Claude Messages and forward to native Anthropic upstream
      return { kind: 'responses', targetUrl: upstreamUrl('v1/messages'), handlerType: 'responses', upstreamMode: 'anthropic-messages' };
    }
    if (isGemini) {
      return {
        kind: 'responses',
        targetUrl: upstreamMode === 'gemini-interactions'
          ? upstreamUrl(`${geminiApiVersion}/interactions`)
          : upstreamUrl(geminiApiVersion),
        handlerType: 'responses',
        upstreamMode,
      };
    }
    // Convert to OpenAI Chat Completions
    return { kind: 'responses', targetUrl: upstreamUrl('v1/chat/completions'), handlerType: 'responses', upstreamMode: 'openai-completions' };
  }

  return undefined;
}

/**
 * Parse fixed route and return target configuration
 * Fixed route: /v1/messages -> /v1/chat/completions
 * Uses [models.default] from proxy_config.toml
 * The mode → target mapping is shared with model-specific routing (resolveUpstreamTarget).
 */
function parseFixedRoute(path: string, proxyConfig: ProxyConfig, env: Env): {
  targetUrl: string;
  targetEndpoint: string;
  handlerType: 'messages' | 'interactions' | 'generateContent' | 'models' | 'token-counting' | 'responses' | 'responses-compact' | 'responses-input-tokens' | 'embeddings' | 'chat-completions';
  upstreamMode?: string;
  modelId?: string;
  forceStreaming?: boolean;
} {
  // Get default config from [models.default]
  const { upstreamMode: defaultMode, baseUrl: defaultBaseUrl } = getDefaultUpstreamConfig(proxyConfig);

  // Endpoints whose target does not depend on the upstream mode keep their own
  // branches; everything else goes through the shared (path × upstream_mode) table.
  if (path === '/v1/messages/count_tokens' || path.startsWith('/v1/messages/count_tokens?')) {
    return {
      targetUrl: buildUpstreamUrl(defaultBaseUrl || '', 'v1/messages/count_tokens'),
      targetEndpoint: 'v1/messages/count_tokens',
      handlerType: 'token-counting',
    };
  }

  // Models endpoint
  if (path === '/v1/models' || path.startsWith('/v1/models?')) {
    return {
      targetUrl: buildUpstreamUrl(defaultBaseUrl || '', 'v1/models'),
      targetEndpoint: 'v1/models',
      handlerType: 'models',
    };
  }

  // Embeddings endpoint — uses [models.EMBEDDING] / [models.embedding] config with priority over defaults
  if (path === '/v1/embeddings' || path.startsWith('/v1/embeddings?')) {
    const embeddingCategory = proxyConfig.models?.EMBEDDING ?? proxyConfig.models?.embedding;
    const embeddingConfig = embeddingCategory && !Array.isArray(embeddingCategory) ? embeddingCategory : undefined;
    // Unlike the other fixed routes this one does NOT fall back to
    // [models.default].base_url: embeddings usually live on a different host
    // (e.g. a local Ollama), so inheriting the default inference host would
    // silently send them somewhere unrelated. Per-entry base_urls do not apply
    // either — this route forwards the caller's model id verbatim and never
    // resolves a model entry — so the category-level base_url is required.
    const embeddingBaseUrl = embeddingConfig?.base_url;
    if (!embeddingBaseUrl) {
      throw new Error(
        '/v1/embeddings requires [models.EMBEDDING].base_url (or [models.embedding].base_url): this route does not inherit [models.default].base_url',
      );
    }
    // Unlike the inference categories, `upstream_mode` here picks the upstream's
    // wire shape rather than a request converter (see EMBEDDING_UPSTREAM_MODES):
    // "ollama-embed" targets Ollama's native POST /api/embed and the handler
    // converts both directions.
    const embeddingMode: EmbeddingUpstreamMode =
      embeddingConfig?.upstream_mode === 'ollama-embed' ? 'ollama-embed' : 'openai-completions';
    return {
      targetUrl: buildUpstreamUrl(embeddingBaseUrl, embeddingMode === 'ollama-embed' ? 'api/embed' : 'v1/embeddings'),
      targetEndpoint: 'v1/embeddings',
      handlerType: 'embeddings',
      upstreamMode: embeddingMode,
    };
  }

  // A fixed route has no route entry to take the Gemini model id from, so it comes
  // from the path (the countTokens and generateContent guards both accept
  // /v1beta/models/ and /v1/models/).
  const isGeminiModelEndpoint = (path.startsWith('/v1beta/models/') || path.startsWith('/v1/models/')) &&
    (path.includes(':countTokens') || path.includes(':generateContent') || path.includes(':streamGenerateContent'));
  const modelMatch = path.includes(':countTokens')
    ? path.match(/\/(v1beta|v1)\/models\/([^:?]+):countTokens/)
    : path.match(/\/(v1beta|v1)\/models\/([^:?]+):(stream)?[Gg]enerateContent/);
  const modelId = modelMatch ? decodeURIComponent(modelMatch[2]) : 'gemini-no-id-at-proxy';

  const resolved = resolveUpstreamTarget({
    path,
    baseUrl: defaultBaseUrl || '',
    upstreamMode: defaultMode,
    dialect: 'fixed-route',
    geminiApiVersion: env.GEMINI_API_VERSION || 'v1beta',
    pathModel: isGeminiModelEndpoint ? modelId : undefined,
  });
  if (!resolved) {
    throw new Error(`Unsupported fixed route: ${path}`);
  }

  const isGeminiMode = defaultMode === 'gemini-generatecontent' || defaultMode === 'gemini-interactions';
  const targetEndpoint = resolved.kind === 'generate-content' && isGeminiMode
    ? `v1beta/models/${path.includes(':streamGenerateContent') ? 'streamGenerateContent' : 'generateContent'}`
    : FIXED_ROUTE_ENDPOINTS[resolved.kind];

  return {
    targetUrl: resolved.targetUrl,
    targetEndpoint,
    handlerType: resolved.handlerType,
    upstreamMode: resolved.upstreamMode,
    modelId: isGeminiModelEndpoint ? modelId : undefined,
    forceStreaming: resolved.forceStreaming,
  };
}

/**
 * Main request handler
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestId = generateRequestId();
    const logger = createLogger(env as Record<string, unknown>);
    const url = new URL(request.url);
    const path = url.pathname;

    // Load proxy config on first request
    const configPath = env.PROXY_CONFIG_PATH;
    const configConsul = env.PROXY_CONFIG_CONSUL;
    const configApollo = env.PROXY_CONFIG_APOLLO;

    // Admin endpoints are restricted to loopback connections only.
    // server.ts injects the real socket address as x-client-address.
    const ADMIN_PATHS = ['/config-reload', '/dashboard'];
    const isAdminPath = ADMIN_PATHS.some(p => path === p || path.startsWith('/dashboard'));
    if (isAdminPath) {
      const clientAddr = request.headers.get('x-client-address') || '';
      const isLoopback = clientAddr === '127.0.0.1' || clientAddr === '::1' || clientAddr === 'localhost';
      if (!isLoopback) {
        return new Response(JSON.stringify({ error: 'Forbidden' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    if (path === '/config-reload') {
      logger.debug(requestId, `${path} Config path: ${configPath}, Consul: ${configConsul}, Apollo: ${configApollo}`);
      try {
        if (!env.PROXY_CONFIG_CONSUL && !env.PROXY_CONFIG_APOLLO) {
          throw new Error('no remote config source is set (PROXY_CONFIG_CONSUL or PROXY_CONFIG_APOLLO).');
        }

        clearProxyConfigCache();
        const proxyConfig = await loadProxyConfig(env);
        dumpProxyConfigToml(proxyConfig);

        return new Response(JSON.stringify({ status: 'ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      } catch (error) {
        // Log full error server-side (may include config URLs/paths); return generic
        // message to the client to avoid leaking internal filesystem or upstream details.
        logger.error(requestId, `${path} failed: ${(error as Error).message}`);
        return new Response(JSON.stringify({
          status: 'failed',
          error: 'Config reload failed; see server logs for details.',
        }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    const proxyConfig = await loadProxyConfig(env);
    const configuredModelIds = getConfiguredModelIds(proxyConfig);

    // Apply general.week_start_day to the windowing helper.
    setWeekStartDay(proxyConfig.general?.week_start_day === 'sunday' ? 'sunday' : 'monday');

    // Sync composite alias states from config: update reverse map and init/clear states.
    const composite = proxyConfig.composite || {};
    updateCompositeAliasReverseMap(composite);
    // setCompositeLimit preserves any existing per-alias event log, so reloads
    // (including post-restart state restored from JSONL) keep their history.
    for (const [alias, targets] of Object.entries(composite)) {
      if (targets.token_limit && typeof targets.token_limit === 'object') {
        const cfg = targets.token_limit;
        setCompositeLimit(alias, cfg.num, cfg.duration);
      } else {
        clearCompositeLimit(alias);
      }
    }
    // Clear states for aliases that no longer exist in config
    for (const alias of compositeAliasStates.keys()) {
      if (!(alias in composite)) {
        clearCompositeLimit(alias);
      }
    }

    let failedModelId: string | undefined;
    let modelFailureRecorded = false;
    let requestStartTime = 0;
    // Set once the request is counted as in-flight (after preflight checks). The
    // release is deferred onto the returned Response so server.ts can fire it when
    // the body finishes streaming, rather than when the handler returns.
    let releaseActiveRequest: (() => void) | undefined;
    // The raw request body's spool (§5.1). Held here so the `finally` around the
    // handler below releases it on every terminal path — including the early
    // returns inside it — rather than once per exit.
    let rawIngressSpool: IngressSpool | undefined;
    // The effective body's inline-binary extraction (§5.2/§5.4), set once the
    // body is parsed. Like the raw spool it is released in the `finally` below:
    // the effective body owns its refs until no attempt can be created any more,
    // and a leaked lease pins a blob against every sweep.
    let inlineExtraction: InlineExtraction | undefined;
    // The §5.9 body-materialization reservation, taken once the body has been
    // received and before it is read. Released in the same `finally` as the two
    // owners above: a leaked reservation is budget no later body can use.
    let materializationLease: AdmissionLease | undefined;

    if (!hasLoggedUpstreamConfig && proxyConfig.general) {
      logger.debug(requestId, `General config: \n\tbudget_to_effort_low=${proxyConfig.general?.budget_to_effort_low}, \n\tbudget_to_effort_medium=${proxyConfig.general?.budget_to_effort_medium}, \n\tbudget_to_effort_high=${proxyConfig.general?.budget_to_effort_high}`);
      hasLoggedUpstreamConfig = true;
    }

    let finalResponse: Response;
    let trajectoryRequest: TrajectoryRequestContext | undefined;
    try {
      finalResponse = await (async (): Promise<Response> => {
    try {
      // Handle CORS preflight
      if (request.method === 'OPTIONS') {
        return handleOptionsRequest(request, env);
      }

      if (path === '/dashboard' && request.method === 'GET') {
        return applyCorsHeaders(handleDashboardPage(env), request, env);
      }

      if (path.startsWith('/dashboard/api/')) {
        const authError = validateDashboardApiAuth(request, proxyConfig);
        if (authError) {
          return applyCorsHeaders(authError, request, env);
        }
      }

      if (path === '/dashboard/api/config' && request.method === 'GET') {
        let configForDashboard = proxyConfig;
        if (url.searchParams.get('reload') === '1') {
          clearProxyConfigCache();
          configForDashboard = await loadProxyConfig(env);
        }
        return applyCorsHeaders(handleDashboardGetConfig(configForDashboard, env), request, env);
      }

      if (path === '/dashboard/api/config' && request.method === 'PUT') {
        const response = await handleDashboardPutConfig(request, env, proxyConfig);
        return applyCorsHeaders(response, request, env);
      }

      if (path === '/dashboard/api/stats/models' && request.method === 'GET') {
        return applyCorsHeaders(handleDashboardModelStats(), request, env);
      }

      if (path === '/dashboard/api/stats/agents' && request.method === 'GET') {
        return applyCorsHeaders(handleDashboardAgentStats(), request, env);
      }

      if (path === '/dashboard/api/tools/blocklist' && request.method === 'GET') {
        return applyCorsHeaders(handleDashboardToolBlocklist(), request, env);
      }

      if (path === '/dashboard/api/tools/toggle-block' && request.method === 'POST') {
        const response = await handleDashboardToggleToolBlock(request);
        return applyCorsHeaders(response, request, env);
      }

      if (path === '/dashboard/api/stats/requests' && request.method === 'GET') {
        return applyCorsHeaders(handleDashboardRequestStats(proxyConfig), request, env);
      }

      if (path === '/dashboard/api/test-model' && request.method === 'POST') {
        const response = await handleDashboardTestModel(request, env, proxyConfig);
        return applyCorsHeaders(response, request, env);
      }

      if (path === '/dashboard/api/quota' && request.method === 'GET') {
        const response = await handleDashboardModelQuota(request, proxyConfig);
        return applyCorsHeaders(response, request, env);
      }

      if (path === '/dashboard/api/global-token-limit' && request.method === 'POST') {
        const response = await handleDashboardGlobalTokenLimit(request, env);
        return applyCorsHeaders(response, request, env);
      }

      if (path === '/dashboard/api/schedule/alias' && request.method === 'POST') {
        const response = await handleDashboardAddScheduleAlias(request, env);
        return applyCorsHeaders(response, request, env);
      }

      {
        const aliasMatch = path.match(/^\/dashboard\/api\/schedule\/alias\/([^/]+)$/);
        if (aliasMatch && request.method === 'DELETE') {
          const alias = decodeURIComponent(aliasMatch[1]);
          const response = handleDashboardRemoveScheduleAlias(env, alias);
          return applyCorsHeaders(response, request, env);
        }
      }

      {
        const targetMatch = path.match(/^\/dashboard\/api\/schedule\/alias\/([^/]+)\/target$/);
        if (targetMatch && request.method === 'POST') {
          const alias = decodeURIComponent(targetMatch[1]);
          const response = await handleDashboardUpsertScheduleTarget(request, env, alias);
          return applyCorsHeaders(response, request, env);
        }
      }

      {
        const targetDeleteMatch = path.match(
          /^\/dashboard\/api\/schedule\/alias\/([^/]+)\/target\/([^/]+)$/,
        );
        if (targetDeleteMatch && request.method === 'DELETE') {
          const alias = decodeURIComponent(targetDeleteMatch[1]);
          const target = decodeURIComponent(targetDeleteMatch[2]);
          const response = handleDashboardRemoveScheduleTarget(env, alias, target);
          return applyCorsHeaders(response, request, env);
        }
      }

      {
        const modelTargetMatch = path.match(/^\/dashboard\/api\/models\/([^/]+)\/([^/]+)$/);
        if (modelTargetMatch && request.method === 'POST') {
          const category = decodeURIComponent(modelTargetMatch[1]);
          const aliasKey = decodeURIComponent(modelTargetMatch[2]);
          const response = await handleDashboardUpsertModelTarget(request, env, category, aliasKey);
          return applyCorsHeaders(response, request, env);
        }
      }

      // Skip favicon requests
      if (path === '/favicon.ico') {
        return new Response(null, { status: 204 });
      }

      // Claude Code sends `HEAD /api/hello` at startup to warm the connection
      // before its first real inference request. It is best-effort traffic the
      // client ignores either way, but answering it locally keeps it off the
      // upstream and off the auth path — Claude Code sends it with no
      // credentials, so the presence check below would reject it with 401.
      // Answered before the auth gate on purpose; no body, per HEAD semantics.
      if (path === '/api/hello') {
        return new Response(null, { status: 200 });
      }

      // Health check endpoint (also for root path)
      if (path === '/health' || path === '/') {
        const { baseUrl: healthBaseUrl } = getDefaultUpstreamConfig(proxyConfig);
        const healthAuth = extractAuthHeaders(request);

        if (!healthBaseUrl) {
          logger.warn(
            requestId,
            'Health check: no default upstream configured ([models.default] table) — skipping upstream model count',
          );
        } else {
          const healthUrl = `${healthBaseUrl}/v1/models`;
          try {
            const { count, cached } = await getModelCount(healthUrl, healthAuth, requestId, logger, env as unknown as Record<string, unknown>);
            if (count > 0) {
              return new Response(JSON.stringify({
                status: 'ok',
                models: count,
                cached,
                version: env.VERSION || 'unknown'
              }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            }
          } catch {
            // Fall through to error
          }
        }
        return new Response(JSON.stringify({
          error: 'No models Found.',
          version: env.VERSION || 'unknown'
        }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Require at least one of: Authorization, x-api-key, x-goog-api-key
      // for model API requests. Health/dashboard/admin paths above are exempt.
      // /v1/models is also exempt: model listing/discovery must work without a
      // credential so SDKs can enumerate. DEV_NO_KEY disables only this
      // presence check; auth_server still applies for non-exempt paths.
      const isModelsListPath = path === '/v1/models' || path.startsWith('/v1/models?');
      const authHeader = request.headers.get('authorization');
      const xApiKey = request.headers.get('x-api-key');
      const xGoogApiKey = request.headers.get('x-goog-api-key');
      const hasAuth = (authHeader && authHeader.trim() !== '') ||
                      (xApiKey && xApiKey.trim() !== '') ||
                      (xGoogApiKey && xGoogApiKey.trim() !== '');
      const devNoKey = env.DEV_NO_KEY === 'true' || env.DEV_NO_KEY === '1';
      if (!hasAuth && !devNoKey && !isModelsListPath) {
        logger.warn(requestId, `Missing auth headers (need Authorization, x-api-key, or x-goog-api-key) for ${path}`);
        return createEndpointErrorResponse(
          new Error('Missing authentication: provide Authorization, x-api-key, or x-goog-api-key header.'),
          path,
          requestId,
          401
        );
      }

      // If auth_server is configured, validate the client's auth headers against it.
      // When auth_with_model is true, defer the auth call until after body parsing
      // so the requested model id can be forwarded as x-resource-for.
      // Skipped for /v1/models (exempt from auth entirely).
      const authUrl = isModelsListPath ? '' : (proxyConfig.remote?.auth_server?.trim() ?? '');
      const authWithModel = proxyConfig.remote?.auth_with_model === true;
      const authWithBody = proxyConfig.remote?.auth_with_body === true;
      let modelUsageOneTimeAuthCode: string | undefined;
      // Auth-response dynamic-routing override: when the auth server returns
      // HTTP 200 with a `targets[]` array, these become a failover ladder for
      // this request (see docs/architecture/auth-stats-protocol.md). Empty ⇒ normal config
      // resolution. Populated in doAuthRequest once the body is read.
      let authTargets: RemoteTargetDescriptor[] = [];
      // Client-IP forwarding headers for the auth_server / record_server sidecars.
      // Computed early so it is in scope for doAuthRequest (which may run now
      // when auth_with_model = false) and for the later stats record calls.
      const sidecarForwardedHeaders = getSidecarForwardedHeaders(request);
      const doAuthRequest = async (
        modelNameForAuth?: string,
        bodyTextForAuth?: string,
      ): Promise<Response | null> => {
        if (!authUrl) return null;
        const authForwardHeaders: Record<string, string> = {};
        if (authHeader) authForwardHeaders['Authorization'] = authHeader;
        if (xApiKey) authForwardHeaders['x-api-key'] = xApiKey;
        if (xGoogApiKey) authForwardHeaders['x-goog-api-key'] = xGoogApiKey;
        const ua = request.headers.get('user-agent');
        if (ua) authForwardHeaders['user-agent'] = ua;
        authForwardHeaders.request_id = requestId;
        authForwardHeaders.endpoint = path;
        if (modelNameForAuth) authForwardHeaders['x-resource-for'] = modelNameForAuth;
        Object.assign(authForwardHeaders, sidecarForwardedHeaders);

        // When auth_with_body is set, forward the entire parsed request body
        // to the auth sidecar as the POST body (raw JSON, no base64). This
        // requires the body to already be parsed, so it only fires on the
        // deferred (post-parse) auth path.
        const sendBody = authWithBody && typeof bodyTextForAuth === 'string';
        if (sendBody) authForwardHeaders['Content-Type'] = 'application/json';

        let authResp: Response;
        try {
          authResp = await fetch(authUrl, {
            method: sendBody ? 'POST' : 'GET',
            headers: authForwardHeaders,
            body: sendBody ? bodyTextForAuth : undefined,
            redirect: 'follow',
          });
        } catch (err) {
          // Only a failed *fetch* is "unreachable". The body read below is a
          // separate `try` on purpose: a proxy-side limit must not be reported
          // as the auth server being down (rule #8), and `max_response_bytes`
          // applies with `[spool] enabled = false` too — that switch decides
          // whether disk is used, not whether the body is bounded.
          logger.warn(requestId, `Auth server (${authUrl}) unreachable: ${(err as Error).message}`);
          return createEndpointErrorResponse(
            new Error(`Authentication service unavailable: could not reach remote auth server (${authUrl}). ${(err as Error).message}`),
            path,
            requestId,
            503,
          );
        }
        const authStatus = authResp.status;
        modelUsageOneTimeAuthCode = authResp.headers.get('one_time_auth_code') || undefined;

        // Read the auth service's response body so a rejection (4xx/5xx) can
        // surface its reason to the client instead of a bare "Authentication
        // failed." — mirrors handleTargetApiError's upstream-message passthrough.
        //
        // §5.7: bounded, like every other remote body this file reads, through
        // `consumeResponseText` rather than `withResponseText` for one reason —
        // the body carries `targets[].key`/`otac` (upstream credentials, see
        // target-retry.ts), and that primitive's trace stage echoes the text it
        // receives. A credential-bearing body is never echoed, so this site
        // receives it without a log stage. §5.9 is the response class (the
        // helper's), because a deferred-auth request already holds its own ingress
        // reservation and this read must not queue behind it — hold-and-wait, see
        // spool-admission.ts.
        let authRespBodyText: string | undefined;
        try {
          authRespBodyText = await consumeResponseText(authResp.body, (text) => text, request.signal);
        } catch (err) {
          // The proxy's own limit — a cap breach, a spill failure, a §5.9
          // refusal — is this request's failure, not the upstream's: rethrow so
          // it reaches the terminal catch and is reported as itself.
          if (err instanceof ClaudeProxyError) throw err;
          // A transport read failure stays best-effort: the generic message below.
        }

        if (authStatus !== 200) {
          const authServiceMessage = extractUpstreamMessage(authRespBodyText);
          logger.warn(requestId, `Remote auth server (${authUrl}) rejected request with status ${authStatus} for ${path}${authServiceMessage ? `: ${authServiceMessage}` : ''}`);
          const detail = authServiceMessage
            ? `Remote auth server rejected the request (HTTP ${authStatus}): ${authServiceMessage}`
            : `Remote auth server rejected the request (HTTP ${authStatus}). This is a failure from the configured remote auth_server.`;
          return createEndpointErrorResponse(new Error(detail), path, requestId, 401);
        }

        // Contract gate: a 200 response MUST advertise the wire-contract
        // `version` field. A missing/blank/non-string version means the auth
        // service does not speak the versioned contract we trust for routing, so
        // reject (401) before parsing any `targets[]` (never silently fall back).
        if (!hasRequiredProtocolVersion(authRespBodyText)) {
          logger.warn(requestId, `Remote auth server (${authUrl}) returned 200 without a valid "version" field for ${path}; rejecting.`);
          return createEndpointErrorResponse(
            new Error('Remote auth server response is missing the required "version" field. This is a failure from the configured remote auth_server.'),
            path,
            requestId,
            401,
          );
        }

        // Auth-response dynamic-routing override: parse the `targets[]` failover
        // ladder. An absent/empty/malformed `targets` yields [] ⇒ normal config
        // resolution. Invalid entries are dropped (loudly) and the ladder
        // continues with the rest.
        const rawTargets = parseAuthTargets(authRespBodyText);
        if (rawTargets.length > 0) {
          const { valid, dropped } = validateDescriptorEntries(rawTargets);
          for (const d of dropped) {
            logger.error(requestId, `Auth targets entry dropped: ${d.reason} (entry=${JSON.stringify(d.entry)})`);
          }
          const maxTargets = proxyConfig.remote?.max_targets ?? DEFAULT_MAX_TARGETS;
          authTargets = dedupeAndCap(valid, maxTargets);
          if (authTargets.length === 0) {
            logger.error(requestId, `Auth server returned ${rawTargets.length} target(s) but all were invalid; falling back to normal config resolution.`);
          } else {
            logger.info(requestId, `Auth targets override accepted: ${authTargets.length} rung(s) (from ${rawTargets.length}, ${dropped.length} dropped).`);
          }
        }
        return null;
      };

      // Early auth runs only when neither auth_with_model nor auth_with_body is
      // set — both require the body to be parsed first, so they defer auth.
      if (authUrl && !authWithModel && !authWithBody) {
        const authError = await doAuthRequest();
        if (authError) return authError;
      }

      // GET /v1/responses/{id} and GET /v1/responses/{id}/input_items —
      // retrieval served from the in-process conversation store (no upstream
      // call). Only intercepted when CONVERSATION_STATE is enabled; otherwise
      // the request falls through to normal routing. Auth-server validation
      // for deferred-auth configs runs here since GETs have no parsed body.
      if (request.method === 'GET' && (env.CONVERSATION_STATE === 'true' || env.CONVERSATION_STATE === '1')) {
        const retrievalMatch = path.match(/^\/v1\/responses\/([^/?]+?)(\/input_items)?$/);
        if (retrievalMatch && retrievalMatch[1] !== 'compact' && retrievalMatch[1] !== 'input_tokens') {
          if (authUrl && (authWithModel || authWithBody)) {
            const authError = await doAuthRequest();
            if (authError) return authError;
          }
          return handleResponsesRetrievalRequest(retrievalMatch[1], retrievalMatch[2] !== undefined, requestId, env, logger);
        }
      }

      const useConfigKey = proxyConfig.remote?.auth_passthrough_with === 'config_key';

      // Global token limit check: only applies when mode flags are enabled (--dashboard/--tui/--agent/--rpc).
      // Shared with the stats recorders, so the counters these checks read are recorded under the same gate.
      const modeFlagsEnabled = areModeFlagsEnabled();
      const globalTokenLimitRaw = proxyConfig.general?.global_token_limit;
      if (modeFlagsEnabled && globalTokenLimitRaw) {
        const parsedGlobal = parseHumanTokenLimit(globalTokenLimitRaw.trim());
        if (parsedGlobal && parsedGlobal.num > 0) {
          const cutoff = getWindowCutoff(parseWindowSpec(parsedGlobal.duration));
          const windowTotal = getTokensInWindowSince(cutoff);
          if (windowTotal >= parsedGlobal.num) {
            throw new OverLimitError(
              `exceed local token limit: global token limit (${parsedGlobal.num} ${parsedGlobal.duration}) reached (${windowTotal}). No further requests will be routed.`
            );
          }
        }
      }

      recordRequestEndpoint(path);
      requestStartTime = Date.now();
      releaseActiveRequest = incrementActiveRequests();

      // Request body: one backpressured, byte-counted receive path (§5.1).
      // `Content-Length` is only a rejection hint — the byte counter inside
      // `receiveIngressBody` is authoritative for every encoding, and a body
      // past `threshold_bytes` spills to disk instead of being held in RAM while
      // the client uploads. The body is then re-wrapped onto the request so
      // downstream handlers can still call request.text() / request.json(), and
      // the raw spool is re-attached across that reconstruction, which copies
      // neither properties nor symbols (§5.1).
      {
        const contentLength = request.headers.get('content-length');
        const declared = contentLength === null ? null : Number.parseInt(contentLength, 10);
        try {
          const spool = await receiveIngressBody(request.body, {
            declaredLength: declared !== null && Number.isFinite(declared) ? declared : null,
          });
          rawIngressSpool = spool;
          // §5.9 byte admission, opt-in via `max_materialized_body_bytes`. The
          // reservation is taken here — body fully received, not yet read — so a
          // body that has to wait for capacity waits before any of it is read
          // (on disk once it spilled, in the spool's memory branch otherwise),
          // and so the whole read + parse + serialize below happens under an
          // admitted reservation. It is independent of `[spool] enabled`: a body
          // the store never touches is materialized here too. With no budget
          // configured this is a no-op.
          materializationLease = await admitMaterialization(spool.size, request.signal);
          if (request.body) {
            request = new Request(request, { body: spool.readStream(), duplex: 'half' } as RequestInit);
            attachIngressSpool(request, spool);
          }
        } catch (error) {
          // A refusal that is not a body rejection — a §5.9 admission error, a
          // client abort while queued — is reported as such, not as a bad body.
          if (error instanceof ClaudeProxyError) {
            logger.warn(requestId, `Request body not admitted: ${(error as Error).message}`);
          } else {
            logger.warn(requestId, `Request body rejected: ${(error as Error).message}`);
          }
          return createEndpointErrorResponse(error as Error, path, requestId);
        }
      }

      let targetUrl: string = '';
      let handlerType: 'models' | 'token-counting' | 'messages' | 'interactions' | 'generateContent' | 'responses' | 'responses-compact' | 'responses-input-tokens' | 'embeddings' | 'chat-completions' = 'messages';
      let modelId: string | undefined;
      // Client-requested model name (pre-alias, from body.model as sent by the
      // caller) — carried into the final runAttempt call for the non-composite/
      // default-route path so response_egress can restore it (modelId gets
      // overwritten with the resolved upstream model id further down).
      let clientRequestedModel: string | undefined;
      let upstreamMode: string | undefined;
      let forceStreaming: boolean = false;
      // Route resolved in the passthrough/fixed path, threaded into the final
      // runAttempt so its request_ingress/response_egress transforms fire (this path
      // bypasses compositeAttempts/buildRouteAttempt which set route otherwise).
      let outerRoute: ModelRouteConfig | undefined;
      // Remote target-retry ladder state. `routeBody` holds the parsed request
      // body (same object mutated by privacy/kompress/erase below) so the ladder
      // can rebuild a fresh Request per rung at dispatch — the body-parse `try`
      // below closes before dispatch, so `body` itself is not in scope there.
      // `useAuthLadder` is set when the auth server returned a `targets[]`
      // override that owns routing for this request (see docs/architecture/auth-stats-protocol.md).
      let routeBody: Record<string, unknown> | undefined;
      let useAuthLadder = false;
      let isGeminiBypass = false;
      const userAgentPrefix = extractUserAgentPrefix(request.headers.get('user-agent'));
      // Structured agent identity — filled in once the request body is parsed
      // (path == '/v1/messages' etc.). Stays at this outer scope so it's
      // visible to the downstream `runAttempt(...)` closure, which threads
      // it into response-side tool stats so request and response records
      // share the same (prefix, ua) key.
      let agent: ResolvedAgent = { prefix: userAgentPrefix, ua: userAgentPrefix };
      let requestToolNames: string[] = ['none'];

      // Tool stats are extracted from the already-parsed body inside the routing
      // block below (where body is parsed anyway for model resolution). recordAgentStat
      // is called there for routed requests. For non-routed paths (models list,
      // dashboard, dynamic routes) there are no tools to record.

      type RouteAttemptHandlerType = 'models' | 'token-counting' | 'messages' | 'interactions' | 'generateContent' | 'responses' | 'responses-compact' | 'responses-input-tokens' | 'embeddings' | 'chat-completions';
      type RouteAttempt = {
        request: Request;
        targetUrl: string;
        handlerType: RouteAttemptHandlerType;
        modelId?: string;
        /** Client-requested model name (pre-alias, e.g. body.model as sent by
         *  the caller) — used to restore the alias in response_egress hooks. */
        clientModel?: string;
        upstreamMode?: string;
        forceStreaming: boolean;
        authHeaders: Record<string, string>;
        compositeTargetName?: string;
        compositeTargetConfig?: CompositeTargetConfig;
        /** Structured {prefix, ua} resolved from request body + User-Agent
         *  header. Carried into the response-tracking closure so request-side
         *  and response-side records share one (prefix, ua) key. Optional for
         *  legacy callers — defaults to UA-only. */
        agent?: ResolvedAgent;
        /** Resolved route config for this attempt; carries the transforms list. */
        route?: ModelRouteConfig;
      };
      let compositeAttempts: RouteAttempt[] | undefined;
      let compositeAliasName: string | undefined;
      let scheduleAliasName: string | undefined;
      let compositeAgentSignals: AgentSignals | undefined;
      // Output tokens of the most recent attempt (set by the usage extractors in
      // runAttempt); feeds agent-signal throughput history. Attempts are sequential.
      let attemptOutputTokens: number | undefined;

      // Privacy filter: sentinel -> original mapping for this request, restored
      // on the client-facing response. Empty unless redaction actually runs.
      const privacyConfig = getPrivacyFilterConfig(env, proxyConfig.privacy_filter);
      const privacyActive = !!privacyConfig;
      let piiMapping: PiiMapping = {};

      // Extract authentication headers early (needed for passthrough)
      const authHeaders = extractAuthHeaders(request);

      // Kompress: lossy, one-directional compression of outbound request text.
      // No response-side handling needed.
      const kompressConfig = getKompressConfig(env);
      const kompressActive = !!kompressConfig && shouldCompressPath(kompressConfig, path);

      // Decision endpoint: POST /decision and POST /v1/decision proxy to a Clef-contract upstream
      if (path === '/decision' || path === '/v1/decision') {
        // The early gate above already ran unless auth is deferred
        // (auth_with_model / auth_with_body). Those modes need the parsed body,
        // and decision returns before the normal post-parse auth call — so
        // run the deferred gate here, reusing the same doAuthRequest closure.
        const decisionBodyText = await readIngressSpoolText(request);
        if (authUrl && (authWithModel || authWithBody)) {
          let decisionModel: string | undefined;
          try {
            const parsed = JSON.parse(decisionBodyText);
            if (parsed && typeof parsed.model === 'string') decisionModel = parsed.model;
          } catch {
            // Invalid JSON is rejected by the handler with a 400.
          }
          const authError = await doAuthRequest(decisionModel, decisionBodyText);
          if (authError) return authError;
        }
        const decisionResponse = await handleDecisionRequest(
          decisionBodyText,
          proxyConfig,
          requestId,
          logger,
        );
        recordRequestTiming(path, Date.now() - requestStartTime);
        return decisionResponse;
      }

      // Passthrough mode: /passthrough/v1/... -> verbatim upstream
      if (path.startsWith(`${PASSTHROUGH_PREFIX}/`)) {
        // The early gate above already ran unless auth is deferred
        // (auth_with_model / auth_with_body). Those modes need the parsed body,
        // and passthrough returns before the normal post-parse auth call — so
        // run the deferred gate here, reusing the same doAuthRequest closure.
        // The handler reads the raw body itself, so the text is only
        // materialized here when a deferred gate needs it (§5.3).
        if (authUrl && (authWithModel || authWithBody)) {
          const passthroughBodyText = await readIngressSpoolText(request);
          let passthroughModel: string | undefined;
          try {
            const parsed = JSON.parse(passthroughBodyText);
            if (parsed && typeof parsed.model === 'string') passthroughModel = parsed.model;
          } catch {
            // Invalid JSON is rejected by the handler with a 400.
          }
          const authError = await doAuthRequest(passthroughModel, passthroughBodyText);
          if (authError) return authError;
        }
        const passthroughResponse = await handlePassthroughRequest(
          request,
          path,
          proxyConfig,
          env,
          logger,
          requestId,
          authHeaders,
          getRawEndpointUserKey(authHeaders),
          modelUsageOneTimeAuthCode,
          sidecarForwardedHeaders,
        );
        // Same timing convention as the normal routes: recorded once the
        // response is available (time-to-first-byte for SSE), keyed on the
        // request path so /passthrough/v1/* shows real min/avg/max in the TUI
        // and dashboard endpoint tables.
        recordRequestTiming(path, Date.now() - requestStartTime);
        return passthroughResponse;
      }
      const endpointUserKey = getRawEndpointUserKey(authHeaders);
      const modelUsageRecordUrl = proxyConfig.remote?.record_server?.trim();
      const modelUsageRecordBody = proxyConfig.remote?.record_response_body === true;
      let modelAuthHeaders = authHeaders;

      // For endpoints that need model-specific routing, extract model from request body
      if (path === '/v1/messages' || path.startsWith('/v1/messages?') ||
          path === '/v1/interactions' || path.startsWith('/v1/interactions?') ||
          path === '/v1/responses' || path.startsWith('/v1/responses?') ||
          path === '/v1/responses/compact' || path.startsWith('/v1/responses/compact?') ||
          path === '/v1/responses/input_tokens' || path.startsWith('/v1/responses/input_tokens?') ||
          (path === '/v1/chat/completions' || path.startsWith('/v1/chat/completions?')) ||
          ((path.startsWith('/v1beta/models/') || path.startsWith('/v1/models/')) && (path.includes(':generateContent') || path.includes(':streamGenerateContent') || path.includes(':countTokens')))) {
        try {
          let bodyText = await readIngressSpoolText(request);
          const body = JSON.parse(bodyText);
          if (proxyConfig.general?.trajectory === true) {
            trajectoryRequest = createTrajectoryRequest(
              path,
              requestId,
              resolveTrajectorySessionId(request.headers),
              body,
            );
          }
          // Keep the parsed body visible at dispatch (the ladder rebuilds a
          // fresh Request per rung from it). Same object reference — the
          // in-place privacy/kompress/erase mutations below stay reflected.
          routeBody = body;

          // §5.4 inline-binary extraction. Replaces base64 payloads at the
          // allowlisted positions with leased BlobRefs so privacy/kompress/judge
          // and the rest of this block do not carry the binary (§5.2). Opt-in
          // (§9.1): the store throws when the section is disabled, so gate here.
          //
          // Ref invariant: every consumer between this point and dispatch reads
          // text, tools or scalars — none reads an allowlisted binary field —
          // and `bodyText` is not read again until the auth call at the
          // boundary. The `request_ingress` hook runs later still, inside
          // `runAttempt`, on this same ref-bearing body: §5.4 keeps a ref a plain
          // JSON object, so a payload position stays opaque to the engine rather
          // than handing it a half-expanded body. From the send boundary on
          // (below), each send decides for itself and none of them expands: a
          // body that still carries refs is streamed, each payload read out of L2
          // at its own offset (§5.3 shape 3), so conversion, validation and that
          // path's hooks see the ref object at the payload position — and a body
          // a converter re-encoded or dropped has no ref left to stream.
          if (getSpoolConfig().enabled) {
            inlineExtraction = await extractInlineBlobs(body);
            if (inlineExtraction.refs > 0) {
              logger.debug(requestId, `Spool: extracted ${inlineExtraction.refs} inline payload(s), ${inlineExtraction.bytes} byte(s) to the blob store from ${path}`);
            }
            // Shape 3 only: a payload JSON would escape stays inline, so this
            // body got that much less RAM relief than its schema allows (§5.3).
            if (inlineExtraction.skipped > 0) {
              logger.warn(requestId, `Spool: left ${inlineExtraction.skipped} inline payload(s) in the body — JSON would escape them, so they cannot become refs`);
            }
          }

          // Extract tool stats from the already-parsed body — avoids a second
          // clone()+parse that would otherwise happen before the routing block.
          requestToolNames = extractToolNamesFromBody(body);
          // Identify the agent by matching the system-content prefix against
          // known clients (e.g. "openclaw/hermes" for OpenClaw's Hermes
          // system prompt). Falls back to the User-Agent prefix when nothing
          // matches. Returns {prefix, ua} so we can display them separately
          // in the Tool Blocklist.
          agent = resolveAgentName(body, userAgentPrefix);
          recordToolRequestChars(extractToolRequestCharLengthsFromBody(body), agent);
          recordAgentStat(agent, requestToolNames);

          // Privacy filter: redact PII out of the request body before routing so
          // every downstream path (single/composite/fusion) operates on redacted
          // text. The mapping is restored on the client-facing response below.
          if (privacyActive) {
            const { mapping } = await redactBody(privacyConfig!, body);
            piiMapping = mapping;
            if (Object.keys(mapping).length > 0) {
              bodyText = JSON.stringify(body);
              recordPrivacyKeysDetected(Object.keys(mapping).length);
              logger.info(requestId, `Privacy filter redacted ${Object.keys(mapping).length} span(s) from ${path}`);
              logger.debug(requestId, `Found: ${Object.entries(mapping).map(([k, v]) => `${k}=${v}`).join(", ")}`);
            }
          }

          // Kompress: drop low-importance tokens from compressible request text
          // (user messages + tool defs/results) to save upstream tokens. Runs
          // after redaction so it operates on already-redacted text. One-directional
          // — no response-side restore. Fails open by default.
          if (kompressActive) {
            const { fragments, savedPct, uncompressed } = await compressBody(kompressConfig!, body);
            // Fail-open is not fail-silent: a fragment the sidecar did not compress,
            // or a batch the char cap suppressed, is reported (rule #8) even though
            // the request still forwards the original text.
            const leftUncompressed = uncompressed.reduce((n, u) => n + u.count, 0);
            if (leftUncompressed > 0) {
              logger.warn(
                requestId,
                `Kompress left ${leftUncompressed} fragment(s) uncompressed from ${path}: ` +
                  uncompressed.map((u) => `${u.reason} (${u.count})`).join('; '),
              );
            }
            if (fragments > 0) {
              bodyText = JSON.stringify(body);
              logger.info(requestId, `Kompress compressed ${fragments} fragment(s), saved ~${savedPct.toFixed(1)}% chars from ${path}`);
            }
          }

          // Tool Judge Sidecar: evaluate tool relevance against user prompt before
          // blocking. Runs after privacy/kompress so it sees the final request body.
          // Fails OPEN — any error/timeout keeps all tools.
          let sidecarEraseNames: string[] = [];
          const judgeResult = await judgeTools(body, proxyConfig, requestId);
          if (judgeResult.called) {
            sidecarEraseNames = judgeResult.eraseNames;
            if (judgeResult.error) {
              logger.warn(requestId, `Tool judge sidecar: ${judgeResult.error}`);
            }
          }

          // Erase blocked tools from the request body before routing so every
          // downstream path (single/composite/fusion) operates on the filtered
          // body. Mirrors the privacy-filter pattern above — mutate `body`, then
          // reserialize `bodyText` so the passthrough reconstruction picks it up.
          if (sidecarEraseNames.length > 0) {
            logger.debug(
              requestId,
              `Tool judge sidecar: erasing ${sidecarEraseNames.length} tool(s) from request: ${sidecarEraseNames.join(', ')}`,
            );
          }
          const eraseResult = eraseBlockedTools(body, logger, requestId, sidecarEraseNames, judgeResult.eraseFactors);
          if (eraseResult.erasedNames.length > 0 || eraseResult.toolChoiceReset) {
            bodyText = JSON.stringify(body);
          }

          // §5.8 external-link projection: when auth is configured to receive the
          // body *and* an object store to upload to, hand it one external link
          // per ref instead of the inline binary. Built here because this is the
          // last point at which the refs are still this request's own — from
          // dispatch on they are copied into an attempt body. A failed upload, an
          // unreachable endpoint or a receipt that disagrees throws out of this
          // block, so auth fails explicitly and no attempt is built (§5.8: never
          // fall back to an empty field or send a broken link).
          let authBodyText: string | undefined;
          const externalUpload = getSpoolConfig().externalUpload;
          if (externalUpload && authWithBody && authUrl && inlineExtraction && inlineExtraction.refs > 0) {
            const links = await uploadBlobsForAuth(inlineExtraction.blobs);
            authBodyText = JSON.stringify(buildAuthProjection(body, links).body);
            logger.debug(requestId, `Spool: uploaded ${links.size} blob(s) and projected ${inlineExtraction.refs} ref(s) for auth_with_body from ${path}`);
          }

          // §5.3 send boundary. The refs survive it: extraction bought its RAM by
          // keeping the payloads out of the body, and re-expanding here would put
          // them back for every consumer downstream of routing — including the
          // several that never read them. Each handler's send reads the refs off
          // the body it is handed and streams each payload at its own offset
          // (shape 3); none of them expands first.
          // Rebuilding the text here is what the pre-boundary branches above
          // already did for a mutated body, and it keeps `bodyText` small (refs,
          // not payloads) for the Request branches below.
          if (inlineExtraction && inlineExtraction.refs > 0) {
            bodyText = JSON.stringify(body);
          }

          // The one consumer that must still see the payloads is the auth
          // server: `auth_with_body` posts this exact text, and §5.8's projection
          // above is its opt-in alternative. Expand a throwaway copy — the refs
          // are small, the payloads stay in the store, and the body that keeps
          // the leases is untouched.
          if (authUrl && authWithBody && !authBodyText && inlineExtraction && inlineExtraction.refs > 0) {
            const authBody = structuredClone(body);
            const expanded = await rehydrateInlineBlobs(authBody);
            authBodyText = JSON.stringify(authBody);
            logger.debug(requestId, `Spool: expanded ${expanded} ref(s) for auth_with_body (no external uploader configured) from ${path}`);
          }

          // §5.9 admission lifetime: "binary reduced to refs: release after
          // extraction". The payloads are refs in `body` and in `bodyText` from
          // the boundary above on, so this request no longer materializes them —
          // the store owns those bytes. Handing the reservation back here is what
          // lets a binary request's own *response* be admitted, and its
          // neighbours in the queue run, while the exchange is still open.
          //
          // A body that kept payloads inline stays charged: `skipped` counts the
          // positions JSON would escape, so the request still materializes binary
          // and the reservation has to keep covering it (repo rule #8 —
          // under-charging is the one direction this budget must not fail in).
          // So does a body with no payload at all: it materializes in full for
          // the whole request.
          //
          // Known bounded remainder: the two `sdk://` branches (`claude.ts` and
          // the OpenAI-format one in `messages.ts`) expand the body before their
          // handler answers 501, so a payload is briefly live again with no
          // reservation under it — bounded by the body's own admitted size, on a
          // route that sends nothing. Every other dispatch path streams its refs
          // (§5.3 shape 3) instead of expanding, so it never re-materializes what
          // this release gave back.
          if (inlineExtraction && inlineExtraction.refs > 0 && inlineExtraction.skipped === 0) {
            materializationLease?.release();
          }

          let modelName = body.model;
          const contextModelMatch = typeof modelName === 'string' ? /^(.+)\[(?:1m|\d+k)\]$/i.exec(modelName) : null;

          if ((path === '/v1/messages' || path.startsWith('/v1/messages?'))
            && contextModelMatch
            && hasBetaFeature(validateBetaFeatures(request.headers.get('anthropic-beta')), 'context-1m-2025-08-07')) {
            modelName = contextModelMatch[1];
            body.model = modelName;
            bodyText = JSON.stringify(body);
          }

          // For generateContent/countTokens endpoint, extract model from URL if not in body
          if (!modelName && (path.startsWith('/v1beta/models/') || path.startsWith('/v1/models/')) && (path.includes(':generateContent') || path.includes(':streamGenerateContent') || path.includes(':countTokens'))) {
            const modelMatch = path.match(/\/(v1beta|v1)\/models\/([^:?]+):(stream)?(?:generateContent|streamGenerateContent|countTokens)/);
            if (modelMatch) {
              modelName = decodeURIComponent(modelMatch[2]);
            }
          }

          // Schedule resolution: a schedule alias picks one of its listed target
          // aliases based on server-local time-of-day/day-of-week, then delegates
          // to the normal composite/fusion/plain routing logic for that target.
          // Single-hop only — if the resolved target is itself a schedule alias,
          // it is treated as a literal name rather than re-resolved.
          if (modelName) {
            const scheduledTarget = resolveScheduleTarget(modelName, proxyConfig);
            if (scheduledTarget) {
              scheduleAliasName = modelName;
              logger.debug(requestId, `Schedule routing: ${modelName} -> ${scheduledTarget}`);
              modelName = scheduledTarget;
            }
          }

          // Deferred auth: runs after the body is parsed when either auth_with_model
          // (forwards x-resource-for) or auth_with_body (forwards the whole body) is set.
          // With §5.8 configured, the body auth receives is the projection built at
          // the boundary above — text and tools carry their final mutated values,
          // every inline payload is an external link.
          if (authUrl && (authWithModel || authWithBody)) {
            const authError = await doAuthRequest(modelName, authBodyText ?? bodyText);
            if (authError) return authError;
          }

          // Remote target-retry ladder: when the auth server returned a `targets[]`
          // override, it owns routing for this request. Skip all config-based
          // resolution here — the ladder builds each rung from a self-contained
          // descriptor at dispatch.
          useAuthLadder = authTargets.length > 0 && !!routeBody && typeof routeBody === 'object';
          if (useAuthLadder) {
            // no-op: per-rung descriptor routing runs at dispatch (before composite dispatch)
          } else if (path === '/v1/chat/completions' || path.startsWith('/v1/chat/completions?')) {
            // Prefer per-model route (e.g. gpt-5.5 in [models.free]) over the global default,
            // so the correct base_url, api_key, and upstream_mode are used.
            const modelRoute = modelName ? getModelRouteConfig(modelName, proxyConfig) : undefined;
            outerRoute = modelRoute;
            const fixedRoute = parseFixedRoute(path, proxyConfig, env);

            if (modelRoute && modelRoute.targetUrl) {
              // Mode → target mapping shared with the other model-route builders.
              const resolved = resolveUpstreamTarget({
                path,
                baseUrl: modelRoute.targetUrl,
                upstreamMode: modelRoute.upstreamMode,
                dialect: 'model-route',
                geminiApiVersion: env.GEMINI_API_VERSION || 'v1beta',
                pathModel: modelRoute.modelAlias || modelName || 'gemini-no-id-at-proxy',
              });
              // This branch only runs for /v1/chat/completions, which the table always maps.
              if (!resolved) {
                throw new Error(`Unsupported upstream target for ${path}`);
              }
              targetUrl = resolved.targetUrl;
              upstreamMode = modelRoute.upstreamMode || fixedRoute.upstreamMode;
            } else {
              targetUrl = fixedRoute.targetUrl;
              upstreamMode = fixedRoute.upstreamMode;
            }
            handlerType = fixedRoute.handlerType;
            modelId = modelName; // Use extracted model name for dashboard stats
            clientRequestedModel = modelName;
            forceStreaming = fixedRoute.forceStreaming || false;

            // Resolve composite/alias model id: if the configured route resolves to a
            // different target model (e.g. "for-claw" → "minimax-m3" → target "MiniMax-M3"),
            // rewrite the model field in the forwarded body so the upstream sees the real
            // model id. Fall back to the original model name if no alias is resolved.
            const resolvedModelAlias = modelRoute?.modelAlias;
            if (resolvedModelAlias && resolvedModelAlias !== modelName) {
              body.model = resolvedModelAlias;
              bodyText = JSON.stringify(body);
              logger.info(requestId, `/v1/chat/completions composite alias resolved: ${modelName} → ${resolvedModelAlias}`);
            }

            // Recreate request with the final effective body; a large non-ref
            // body spills once and streams from disk at each point of use.
            const effectiveBody = await createTextEgressBody(bodyText, 'eff-');
            request = new Request(request.url, {
              method: request.method,
              headers: request.headers,
              body: effectiveBody.body,
              ...(effectiveBody.spilled ? { duplex: 'half' } : {}),
            } as RequestInit);

            // Transform auth headers, then override with model-specific api_key if config_key mode
            modelAuthHeaders = transformAuthHeadersForUpstream(request, upstreamMode || 'openai-completions', path, requestId, env as Record<string, unknown>);
            // Same free-section rule as the normal routing paths: models in
            // [models.free] always use their configured api_key (client key
            // is never forwarded upstream for these routes).
            if ((useConfigKey || (modelRoute?.section === 'free' || modelRoute?.section === 'FREE')) && modelRoute?.apiKey) {
              modelAuthHeaders = { ...modelAuthHeaders, ...formatApiKeyForUpstream(modelRoute.apiKey, upstreamMode || 'openai-completions') };
            }
          } else if (modelName && proxyConfig.models) {
            clientRequestedModel = modelName;
            // ---- Coordinator mode: route to planner or executor based on stage ----
            if (getCompositeAliasMode(modelName, proxyConfig) === 'coordinator') {
              const coordPlan = resolveCoordinatorPlan(modelName, proxyConfig);
              if (coordPlan) {
                const messages = Array.isArray(body?.messages) ? body.messages as unknown[] : [];
                const stage = detectCoordinatorStage(messages, coordPlan.triggerTools);
                const chosenRoute = stage === 'executing' ? coordPlan.executorRoute : coordPlan.plannerRoute;
                const chosenName = stage === 'executing' ? coordPlan.executorName : coordPlan.plannerName;
                logger.info(requestId, `[coordinator] alias=${modelName} stage=${stage} model=${chosenRoute.modelAlias || chosenName}`);
                // Inject a single resolved candidate; the standard compositeAttempts machinery below will build the full attempt.
                (request as any)._coordCandidate = { modelName: chosenName, route: chosenRoute, targetConfig: {} } as CompositeRouteCandidate;
              }
            }

            // ---- Fusion mode: parallel fan-out → judge → synthesis ----
            if (!((request as any)._fusionPlan) && getCompositeAliasMode(modelName, proxyConfig) === 'fusion') {
              const fusionPlan = resolveFusionPlan(modelName, proxyConfig);
              if (fusionPlan) {
                // token_limit check (covers all panel+judge+synth targets under the alias)
                if (modeFlagsEnabled && proxyConfig.composite?.[modelName]?.token_limit !== undefined) {
                  const limitCfg = proxyConfig.composite[modelName].token_limit!;
                  const allTargets = [
                    ...fusionPlan.panel.map(p => p.route.modelAlias || p.modelName),
                    ...(fusionPlan.judge ? [fusionPlan.judge.route.modelAlias || fusionPlan.judge.modelName] : []),
                    fusionPlan.synth.route.modelAlias || fusionPlan.synth.modelName,
                  ];
                  const totalUsed = getCompositeAliasTokenUsage(modelName, allTargets);
                  if (totalUsed >= limitCfg.num) {
                    throw new OverLimitError(
                      `exceed local token limit: composite alias '${modelName}' token limit (${limitCfg.num} ${limitCfg.duration}) reached (${totalUsed}).`
                    );
                  }
                }
                logger.info(requestId, `Fusion routing: ${modelName} → ${fusionPlan.panel.length} panel(s) + judge(${fusionPlan.judge?.modelName ?? 'none'}) + synth(${fusionPlan.synth.modelName})`);
                compositeAliasName = modelName;
                // runFusion is defined lower in this closure; call it after runAttempt is defined.
                // We set a sentinel so the compositeAttempts path is skipped.
                (request as any)._fusionPlan = fusionPlan;
                (request as any)._fusionBody = body;
                // Fall through with empty compositeAttempts — fusion is handled at dispatch time below
                compositeAttempts = [];
              }
            }

            if (!((request as any)._fusionPlan)) {
            // Build decision context from request body for ability-based target selection
            const decisionContext: DecisionRequestContext = {
              requestId,
              prompt: '',
              recentUserMessages: [],
              recentToolCalls: [],
              tools: [],
            };

            // Extract user messages and tool calls from body
            if (body && Array.isArray(body.messages)) {
              const userMessages: string[] = [];
              const toolCalls: Array<{ name: string; args: unknown }> = [];

              for (const msg of body.messages) {
                if (!msg || typeof msg !== 'object') continue;
                const m = msg as Record<string, unknown>;
                const role = m.role === 'model' ? 'assistant' : (m.role as string);
                const content = m.parts ?? m.content;

                if (role === 'user') {
                  // Extract text from content
                  let text = '';
                  if (typeof content === 'string') {
                    text = content;
                  } else if (Array.isArray(content)) {
                    for (const block of content) {
                      if (block && typeof block === 'object' && typeof (block as Record<string, unknown>).text === 'string') {
                        text += (block as Record<string, unknown>).text + '\n';
                      }
                    }
                    text = text.trim();
                  }
                  if (text) userMessages.push(text);
                } else if (role === 'assistant') {
                  // Extract tool calls
                  if (Array.isArray(content)) {
                    for (const block of content) {
                      if (block && typeof block === 'object') {
                        const b = block as Record<string, unknown>;
                        if (b.type === 'tool_use' && typeof b.name === 'string') {
                          toolCalls.push({ name: b.name, args: b.input ?? {} });
                        } else if (b.functionCall && typeof b.functionCall === 'object') {
                          const fc = b.functionCall as Record<string, unknown>;
                          if (typeof fc.name === 'string') toolCalls.push({ name: fc.name, args: fc.args ?? {} });
                        }
                      }
                    }
                  }
                  if (Array.isArray(m.tool_calls)) {
                    for (const call of m.tool_calls) {
                      if (!call || typeof call !== 'object') continue;
                      const fn = (call as Record<string, unknown>).function;
                      if (fn && typeof fn === 'object') {
                        const f = fn as Record<string, unknown>;
                        if (typeof f.name === 'string') {
                          let args: unknown = {};
                          try { args = JSON.parse(typeof f.arguments === 'string' ? f.arguments : '{}'); } catch { args = f.arguments ?? {}; }
                          toolCalls.push({ name: f.name, args });
                        }
                      }
                    }
                  }
                  const functionCall = m.function_call;
                  if (functionCall && typeof functionCall === 'object') {
                    const f = functionCall as Record<string, unknown>;
                    if (typeof f.name === 'string') {
                      let args: unknown = {};
                      try { args = JSON.parse(typeof f.arguments === 'string' ? f.arguments : '{}'); } catch { args = f.arguments ?? {}; }
                      toolCalls.push({ name: f.name, args });
                    }
                  }
                }
              }

              // Last user message is the current prompt, earlier ones are context
              if (userMessages.length > 0) {
                decisionContext.prompt = userMessages[userMessages.length - 1];
                decisionContext.recentUserMessages = userMessages.slice(0, -1).slice(-3);
              }
              decisionContext.recentToolCalls = toolCalls.slice(-5);
            }

            // Extract available tools from body
            if (body && Array.isArray(body.tools)) {
              decisionContext.tools = body.tools.map((t: any) => ({
                name: t.name || (t.function?.name || ''),
                description: t.description || (t.function?.description || ''),
              })).filter((t: any) => t.name);
            }

            // Parse agent signals (x-claude-code-* hints, Codex/pi identity,
            // TokenCake body metadata) before decision resolution so the
            // decision state can be enriched with them (plan §4). Opt-in via
            // [agent_routing]; disabled keeps today's ordering untouched.
            const agentRouting = resolveAgentRoutingConfig(modelName, proxyConfig);
            if (agentRouting.enabled) {
              try {
                compositeAgentSignals = parseAgentSignals(request, body, { requestId, logger });
                decisionContext.agentSignals = compositeAgentSignals;
              } catch (err) {
                compositeAgentSignals = undefined;
                logger.error(requestId, `[agent-routing] signal parsing failed; using static ordering: ${(err as Error)?.message ?? err}`);
              }
            }

            // Try decision-aware resolution first
            let compositeCandidates = await resolveCompositeWithDecision(modelName, proxyConfig, decisionContext);

            // Fall back to default logic if decision API not used or failed
            if (!compositeCandidates) {
              compositeCandidates = getCompositeRouteCandidates(modelName, proxyConfig);
            }

            // Deterministic pre-order: agent-signal rules re-sort candidates
            // (never drop); no matching rule keeps the incoming order.
            if (compositeAgentSignals && compositeCandidates.length > 0) {
              try {
                const history = getAgentModelHistory();
                recordAgentSignalSamples(compositeAgentSignals, history);
                const reordered = reorderCandidatesForAgentSignals(compositeAgentSignals, compositeCandidates, history, { stallThresholdS: agentRouting.stallThresholdS });
                if (reordered.rule) {
                  compositeCandidates = reordered.candidates;
                  noteAgentRoutingRuleHit(modelName, reordered.rule);
                  const stallS = compositeAgentSignals.predictedStallS ?? history.predictToolStallS(compositeAgentSignals.client);
                  logger.debug(requestId, `[agent-routing] req=${requestId} class=${compositeAgentSignals.requestClass ?? 'main'} agent=${compositeAgentSignals.agentType ?? '-'} stall=${stallS ?? '-'}s chose=${compositeCandidates[0]?.modelName ?? '-'} rule=${reordered.rule}`);
                }
              } catch (err) {
                logger.error(requestId, `[agent-routing] reorder failed; using static ordering: ${(err as Error)?.message ?? err}`);
              }
            }

            compositeAliasName = (compositeCandidates.length > 0 || (request as any)._coordCandidate) ? modelName : undefined;

            // Token-limit enforcement: check tokens in the current duration window against the alias-level limit.
            if (modeFlagsEnabled && compositeCandidates.length > 0 && proxyConfig.composite?.[modelName]?.token_limit !== undefined) {
              const limitCfg = proxyConfig.composite[modelName].token_limit!;
              const targetModels = compositeCandidates.map((c) => c.route.modelAlias || c.modelName);
              const totalUsed = getCompositeAliasTokenUsage(modelName, targetModels);
              logger.debug(requestId, `Composite alias ${modelName}: window tokens ${totalUsed} across ${compositeCandidates.length} targets, limit ${limitCfg.num} (${limitCfg.duration})`);
              if (totalUsed >= limitCfg.num) {
                logger.info(requestId, `Rejecting request for ${modelName}: ${totalUsed} window tokens >= limit ${limitCfg.num}`);
                throw new OverLimitError(
                  `exceed local token limit: composite alias '${modelName}' token limit (${limitCfg.num} ${limitCfg.duration}) reached (${totalUsed}). No further requests will be routed through this alias.`
                );
              }
            }

            // Coordinator pre-selects a single candidate; bypass share/fallback ordering.
            const coordCandidate = (request as any)._coordCandidate as CompositeRouteCandidate | undefined;
            const routeCandidates: CompositeRouteCandidate[] = coordCandidate
              ? [coordCandidate]
              : compositeCandidates.length > 0
                ? orderCompositeCandidatesForRuntimeShare(modelName, compositeCandidates)
                : [{ modelName, route: getModelRouteConfig(modelName, proxyConfig), targetConfig: {} }];

            // Get client connection info from headers (added by Node.js server adapter)
            const clientAddress = request.headers.get('x-client-address') || 'unknown';
            const clientPort = request.headers.get('x-client-port') || 'unknown';

            compositeAttempts = await Promise.all(routeCandidates.map(async ({ modelName: candidateName, route, targetConfig }) => {
              logger.debug(requestId, `Composite candidate ${modelName} -> ${candidateName} via ${route.targetUrl} (${route.upstreamMode}) [client ${clientAddress}:${clientPort}]`);

              const upstreamModelName = route.modelAlias || candidateName;
              const attemptBody = await createTextEgressBody(JSON.stringify({
                ...body,
                model: upstreamModelName,
              }), 'att-');

              const candidateRequest = new Request(request.url, {
                method: request.method,
                headers: request.headers,
                body: attemptBody.body,
                ...(attemptBody.spilled ? { duplex: 'half' } : {}),
              } as RequestInit);

              let candidateAuthHeaders = transformAuthHeadersForUpstream(candidateRequest, route.upstreamMode, path, requestId, env as Record<string, unknown>);

              if (route.apiKey && (route.section === 'free' || route.section === 'FREE' || useConfigKey)) {
                if (route.upstreamMode === 'openai-completions') {
                  if (route.modelAlias) {
                    candidateAuthHeaders = { ...candidateAuthHeaders, ...formatApiKeyForUpstream(route.apiKey, route.upstreamMode) };
                  }
                } else {
                  candidateAuthHeaders = { ...candidateAuthHeaders, ...formatApiKeyForUpstream(route.apiKey, route.upstreamMode) };
                }
              }

              const resolved = resolveUpstreamTarget({
                path,
                baseUrl: route.targetUrl,
                upstreamMode: route.upstreamMode,
                dialect: 'model-route',
                geminiApiVersion: env.GEMINI_API_VERSION || 'v1beta',
                pathModel: upstreamModelName,
                bodyStream: body?.stream === true,
              });

              const candidateTargetUrl = resolved?.targetUrl ?? '';
              const candidateHandlerType: RouteAttempt['handlerType'] = resolved?.handlerType ?? 'messages';
              const candidateUpstreamMode = resolved?.upstreamMode;
              const candidateForceStreaming = resolved?.forceStreaming ?? false;

              return {
                request: candidateRequest,
                targetUrl: candidateTargetUrl,
                handlerType: candidateHandlerType,
                modelId: upstreamModelName,
                clientModel: modelName,
                upstreamMode: candidateUpstreamMode,
                forceStreaming: candidateForceStreaming,
                authHeaders: candidateAuthHeaders,
                compositeTargetName: compositeAliasName ? candidateName : undefined,
                compositeTargetConfig: compositeAliasName ? targetConfig : undefined,
                route,
              };
            }));

            const firstAttempt = compositeAttempts[0];
            targetUrl = firstAttempt.targetUrl;
            handlerType = firstAttempt.handlerType;
            modelId = firstAttempt.modelId;
            upstreamMode = firstAttempt.upstreamMode;
            forceStreaming = firstAttempt.forceStreaming;
            modelAuthHeaders = firstAttempt.authHeaders;
            request = firstAttempt.request;

            logger.debug(requestId, `Model-specific routing: ${modelName} -> ${targetUrl} (${upstreamMode}) [${handlerType}]`);
            } // end if (!fusionPlan)
          } else {
            // No model-specific config, use default routing
            const fixedRoute = parseFixedRoute(path, proxyConfig, env);
            targetUrl = fixedRoute.targetUrl;
            handlerType = fixedRoute.handlerType;
            upstreamMode = fixedRoute.upstreamMode;
            modelId = fixedRoute.modelId;
            forceStreaming = fixedRoute.forceStreaming || false;

            // Recreate request with the final effective body; a large non-ref
            // body spills once and streams from disk at each point of use.
            const effectiveBody = await createTextEgressBody(bodyText, 'eff-');
            request = new Request(request.url, {
              method: request.method,
              headers: request.headers,
              body: effectiveBody.body,
              ...(effectiveBody.spilled ? { duplex: 'half' } : {}),
            } as RequestInit);

            // In config_key mode, apply [models.default] api_key for models
            // that fall through to the default route (no model-specific entry).
            if (useConfigKey) {
              const defaultCategory = proxyConfig.models?.default;
              const defaultApiKey = defaultCategory && !Array.isArray(defaultCategory) ? defaultCategory.api_key : undefined;
              if (defaultApiKey && upstreamMode) {
                modelAuthHeaders = {
                  ...transformAuthHeadersForUpstream(request, upstreamMode, path, requestId, env as Record<string, unknown>),
                  ...formatApiKeyForUpstream(defaultApiKey, upstreamMode),
                };
              }
            }
          }
        } catch (error) {
          // Re-raise typed proxy errors (e.g. OverLimitError from composite /
          // global token-limit checks) so the client sees the correct status and
          // error type. Only swallow generic errors as a 400 body-parse failure.
          if (error instanceof ClaudeProxyError) {
            logger.error(requestId, `Proxy error during model routing ${path}: ${error.message}`);
            return createEndpointErrorResponse(error, path, requestId);
          }
          logger.error(requestId, `Failed to parse request body for model routing ${path}: ${(error as Error).message}`);
          const invalidBodyError = new ClaudeProxyError('Invalid request body', 400, 'invalid_request_error');
          if (path === '/v1/chat/completions' || path.startsWith('/v1/chat/completions?')) {
            return new Response(JSON.stringify({
              error: { message: invalidBodyError.message, type: invalidBodyError.type, code: null },
            }), {
              status: 400,
              headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
            });
          }
          if (path === '/v1/responses' || path.startsWith('/v1/responses/') || path.startsWith('/v1/responses?')) {
            return createResponsesErrorResponse(
              new ResponsesApiError(invalidBodyError.message, 400, 'invalid_request_error'),
              requestId,
            );
          }
          if (path === '/v1/interactions' || path.startsWith('/v1/interactions?')) {
            return new Response(JSON.stringify({
              error: { message: invalidBodyError.message, code: 'invalid_request' },
            }), {
              status: 400,
              headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
            });
          }
          if ((path.startsWith('/v1beta/models/') || path.startsWith('/v1/models/')) &&
              (path.includes(':generateContent') || path.includes(':streamGenerateContent') || path.includes(':countTokens'))) {
            return new Response(JSON.stringify({
              error: { code: 400, message: invalidBodyError.message, status: 'INVALID_ARGUMENT' },
            }), {
              status: 400,
              headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
            });
          }
          return createErrorResponse(invalidBodyError, requestId);
        }
      } else if (isDynamicRoute(path)) {
        // Dynamic routing: /http/host/... or /https/host/...
        // Opt-in: disabled unless ENABLE_DYNAMIC_ROUTING is set. Reject explicitly
        // instead of falling through to fixed routing, which would silently
        // reinterpret the path as a fixed route.
        if (!isDynamicRoutingEnabled(env)) {
          logger.warn(requestId, `Dynamic routing disabled (set ENABLE_DYNAMIC_ROUTING=true to enable): ${path}`);
          return createErrorResponse(new Error('Dynamic routing is disabled.'), requestId, 403);
        }
        // Validate parsed host against config-approved upstream hosts (SSRF protection).
        let parsedRoute;
        try {
          parsedRoute = parseDynamicRoute(path);
        } catch (err) {
          logger.error(requestId, `Dynamic route parse error for ${path}: ${(err as Error).message}`);
          return createErrorResponse(new Error('Invalid dynamic route.'), requestId, 400);
        }
        const parsedHost = new URL(parsedRoute.targetConfig.targetUrl).host;
        const allowedHosts = getAllowedHostsFromConfig(proxyConfig);
        if (!isHostAllowed(parsedHost, allowedHosts.join(','))) {
          logger.warn(requestId, `SSRF blocked: host '${parsedHost}' not in allowed list [${allowedHosts.join(', ')}]`);
          return createErrorResponse(new Error('Target host not allowed.'), requestId, 403);
        }
        const { claudeEndpoint, modelId: dynModelId, targetConfig } = parsedRoute;
        handlerType = getHandlerType(claudeEndpoint);
        modelId = dynModelId;
        targetUrl = buildTargetUrl(targetConfig, claudeEndpoint, dynModelId);
        // Auth headers forwarded as-is for dynamic routes
        modelAuthHeaders = authHeaders;
      } else {
        // Deferred auth for non-body-parsed paths: no model or body available,
        // auth runs with neither x-resource-for nor a body. auth_with_body has
        // no effect on these routes (there is no parsed body to forward).
        if (authUrl && (authWithModel || authWithBody)) {
          const authError = await doAuthRequest();
          if (authError) return authError;
        }

        // Fixed routing: /v1/messages -> /v1/chat/completions
        const fixedRoute = parseFixedRoute(path, proxyConfig, env);
        targetUrl = fixedRoute.targetUrl;
        handlerType = fixedRoute.handlerType;
        upstreamMode = fixedRoute.upstreamMode;
        modelId = fixedRoute.modelId;
        
        // Transform auth headers for fixed route based on upstream mode and endpoint
        if (upstreamMode) {
          modelAuthHeaders = transformAuthHeadersForUpstream(request, upstreamMode, path, requestId, env as Record<string, unknown>);

          // Debug log: show auth header keys and partial values for fixed routing
          const authKeys = Object.keys(modelAuthHeaders);
          if (authKeys.length > 0) {
            authKeys.forEach(key => {
              const value = modelAuthHeaders[key];
              const partialValue = value.length > 8 ? `${value.substring(0, 4)}...${value.substring(value.length - 4)}` : '***';
              logger.debug(requestId, `Auth header for fixed routing ${upstreamMode}: ${key}=${partialValue}`);
            });
          } else {
            logger.debug(requestId, `No auth headers found for fixed routing ${upstreamMode}`);
          }

          // In config_key mode, override with [models.default] api_key for fixed routing
          if (useConfigKey) {
            const defaultCategory = proxyConfig.models?.default;
            const defaultApiKey = defaultCategory && !Array.isArray(defaultCategory) ? defaultCategory.api_key : undefined;
            if (defaultApiKey) {
              modelAuthHeaders = { ...modelAuthHeaders, ...formatApiKeyForUpstream(defaultApiKey, upstreamMode) };
            }
          }
        }

        // Embeddings endpoint: apply [models.EMBEDDING] / [models.embedding] api_key if configured
        if (path === '/v1/embeddings' || path.startsWith('/v1/embeddings?')) {
          const embeddingCategory = proxyConfig.models?.EMBEDDING ?? proxyConfig.models?.embedding;
          const embeddingConfig = embeddingCategory && !Array.isArray(embeddingCategory) ? embeddingCategory : undefined;
          const embeddingApiKey = embeddingConfig?.api_key;
          if (embeddingApiKey) {
            modelAuthHeaders = {
              ...modelAuthHeaders,
              ...formatApiKeyForUpstream(embeddingApiKey, upstreamMode || 'openai-completions'),
            };
            logger.debug(requestId, `Applied [models.embedding] api_key for embeddings request`);
          }
        }
      }

      // Build a RouteAttempt for a given {modelName, route} pair and a body object.
      // Shares the mode → target table with the compositeAttempts.map() block above
      // (resolveUpstreamTarget).
      const buildRouteAttempt = async (
        candidateName: string,
        route: ModelRouteConfig,
        bodyObj: Record<string, unknown>,
        forceStreamOverride?: boolean,
      ): Promise<RouteAttempt> => {
        const upstreamModelName = route.modelAlias || candidateName;
        const attemptBody = await createTextEgressBody(
          JSON.stringify({ ...bodyObj, model: upstreamModelName }),
          'att-',
        );
        const candidateRequest = new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: attemptBody.body,
          ...(attemptBody.spilled ? { duplex: 'half' } : {}),
        } as RequestInit);

        let candidateAuthHeaders = transformAuthHeadersForUpstream(candidateRequest, route.upstreamMode, path, requestId, env as Record<string, unknown>);
        if (route.apiKey && (route.section === 'free' || route.section === 'FREE' || route.explicitApiKey || useConfigKey)) {
          if (route.upstreamMode === 'openai-completions') {
            if (route.modelAlias) {
              candidateAuthHeaders = { ...candidateAuthHeaders, ...formatApiKeyForUpstream(route.apiKey, route.upstreamMode) };
            }
          } else {
            candidateAuthHeaders = { ...candidateAuthHeaders, ...formatApiKeyForUpstream(route.apiKey, route.upstreamMode) };
          }
        }

        if (route.upstreamMode === 'openai-completions') {
          const authVal = candidateAuthHeaders['Authorization'] || candidateAuthHeaders['x-api-key'];
          if (authVal) {
            const masked = authVal.length > 8 ? `${authVal.substring(0, 8)}...` : '***';
            const attemptLogger = createLogger(env as Record<string, unknown>);
            attemptLogger.debug(requestId, `Upstream Authorization: ${masked}`);
          }
        }

        const resolved = resolveUpstreamTarget({
          path,
          baseUrl: route.targetUrl,
          upstreamMode: route.upstreamMode,
          dialect: 'model-route',
          geminiApiVersion: env.GEMINI_API_VERSION || 'v1beta',
          pathModel: upstreamModelName,
          bodyStream: bodyObj.stream === true,
          forceStream: forceStreamOverride,
        });

        const candidateTargetUrl = resolved?.targetUrl ?? '';
        const candidateHandlerType: RouteAttempt['handlerType'] = resolved?.handlerType ?? 'messages';
        const candidateUpstreamMode = resolved?.upstreamMode;
        const candidateForceStreaming = resolved?.forceStreaming ?? forceStreamOverride ?? false;

        return {
          request: candidateRequest,
          targetUrl: candidateTargetUrl,
          handlerType: candidateHandlerType,
          modelId: upstreamModelName,
          clientModel: clientRequestedModel,
          upstreamMode: candidateUpstreamMode,
          forceStreaming: candidateForceStreaming,
          authHeaders: candidateAuthHeaders,
          route,
        };
      };

      // Extract the last user-turn text from the inbound body (Anthropic Messages format).
      // Used by runFusion to build judge/synthesis prompts.
      const extractUserPrompt = (bodyObj: Record<string, unknown>): string => {
        const msgs = bodyObj.messages;
        if (!Array.isArray(msgs) || msgs.length === 0) return '';
        // Walk backwards to find the last user message
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i] as Record<string, unknown>;
          if (m.role === 'user') {
            if (typeof m.content === 'string') return m.content;
            if (Array.isArray(m.content)) {
              return (m.content as Array<Record<string, unknown>>)
                .filter(b => b.type === 'text')
                .map(b => String(b.text ?? ''))
                .join('\n');
            }
          }
        }
        return '';
      };

      // Read the full JSON body of a (non-streaming) Response the caller is done
      // with (§5.7). A panel or judge response is never forwarded to the client,
      // so this consumes the body through the same bounded receive as every
      // other response: `resp.clone().json()` would hold a second copy of the
      // whole body while it parses — an image panel response pays for its base64
      // payload twice — and would leave the receive's spill unreleased.
      const readResponseJson = async (resp: Response, stageUrl: string): Promise<Record<string, unknown> | null> => {
        const ct = resp.headers.get('content-type') || '';
        if (!ct.includes('application/json') || !resp.body) return null;
        try {
          return await receiveJsonResponse<Record<string, unknown>>(resp, requestId, logger, stageUrl, request.signal);
        } catch (error) {
          // A cap breach, a spill failure or a §5.9 refusal is the proxy's own
          // limit and must not be reported to the client as this panel's answer
          // (rule #8). A body advertised as JSON but not parseable stays the
          // "non-JSON response" diagnostic it has always been.
          if (error instanceof ClaudeProxyError) throw error;
          return null;
        }
      };

      // Extract text content from a Claude-format or OpenAI-format response payload.
      const extractResponseText = (payload: Record<string, unknown>): string => {
        // Anthropic Messages format
        if (Array.isArray(payload.content)) {
          return (payload.content as Array<Record<string, unknown>>)
            .filter(b => b.type === 'text')
            .map(b => String(b.text ?? ''))
            .join('\n');
        }
        // OpenAI completions format
        const choices = payload.choices as Array<Record<string, unknown>> | undefined;
        if (Array.isArray(choices) && choices.length > 0) {
          const msg = choices[0].message as Record<string, unknown> | undefined;
          if (msg && typeof msg.content === 'string') return msg.content;
        }
        return '';
      };

      // ---- Fusion orchestrator ----
      const runFusion = async (plan: FusionPlan, bodyObj: Record<string, unknown>): Promise<Response> => {
        const { options } = plan;
        const fusionDepth = parseInt(request.headers.get('x-fusion-depth') || '0', 10);
        if (fusionDepth >= 1) {
          throw new Error(`fusion_invocation_capped: alias '${plan.alias}' cannot recursively invoke fusion`);
        }

        const userPrompt = extractUserPrompt(bodyObj);
        const panelErrors: Array<{ model: string; error: string }> = [];
        const panelTexts: Array<{ model: string; text: string }> = [];

        // ---- Stage 1: Panel fan-out (parallel, windowed by max_concurrent) ----
        const panelTargets = plan.panel;
        const batchSize = Math.max(1, Math.min(options.max_concurrent, panelTargets.length));

        for (let batchStart = 0; batchStart < panelTargets.length; batchStart += batchSize) {
          const batch = panelTargets.slice(batchStart, batchStart + batchSize);
          // Panel calls are always non-streaming so bodies can be buffered for aggregation
          const batchBodies = await Promise.all(batch.map(t =>
            buildRouteAttempt(t.modelName, t.route, { ...bodyObj, stream: false })
          ));
          // Attach fusion depth header to prevent recursive expansion without
          // reading the attempt body back into a string.
          const batchAttempts = batchBodies.map((a) => ({
            ...a,
            request: new Request(a.request.url, {
              method: a.request.method,
              headers: new Headers({ ...Object.fromEntries(a.request.headers.entries()), 'x-fusion-depth': '1' }),
              body: a.request.body,
              duplex: 'half',
            } as RequestInit),
          }));

          const timeoutMs = options.panel_timeout_ms;
          const settled = await Promise.allSettled(
            batchAttempts.map(a => {
              // Clear the timer whichever way the race settles: a panel call
              // that answers on time must not leave a 60 s timer holding the
              // process (and the dashboard's timer heap) open behind it.
              let timer: ReturnType<typeof setTimeout>;
              const timeout = new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`panel timeout after ${timeoutMs}ms`)), timeoutMs);
              });
              return Promise.race([runAttempt(a), timeout]).finally(() => clearTimeout(timer));
            })
          );

          for (let i = 0; i < batch.length; i++) {
            const result = settled[i];
            const modelName = batch[i].modelName;
            if (result.status === 'fulfilled') {
              const json = await readResponseJson(result.value, batchAttempts[i].targetUrl);
              if (json) {
                const text = extractResponseText(json);
                if (text) {
                  panelTexts.push({ model: modelName, text });
                } else {
                  panelErrors.push({ model: modelName, error: 'empty response' });
                }
              } else {
                panelErrors.push({ model: modelName, error: 'non-JSON response' });
              }
            } else {
              panelErrors.push({ model: modelName, error: (result.reason as Error).message });
              logger.warn(requestId, `Fusion panel ${modelName} failed: ${(result.reason as Error).message}`);
            }
          }
        }

        if (panelTexts.length < options.min_panel) {
          const errorMsg = panelTexts.length === 0
            ? `all_panels_failed: no panel model returned a usable response (errors: ${panelErrors.map(e => `${e.model}: ${e.error}`).join('; ')})`
            : `insufficient_panels: only ${panelTexts.length}/${options.min_panel} required panels succeeded`;
          throw new Error(errorMsg);
        }

        logger.info(requestId, `Fusion panel complete: ${panelTexts.length} succeeded, ${panelErrors.length} failed`);

        // ---- Stage 2: Judge ----
        let analysis: Record<string, unknown> | null = null;
        if (plan.judge) {
          const panelSection = panelTexts
            .map(p => `--- MODEL: ${p.model} ---\n${p.text}`)
            .join('\n\n');
          const judgePromptText =
            `You are a meta-analyst comparing responses from multiple expert models.\n\n` +
            `ORIGINAL PROMPT:\n${userPrompt}\n\n` +
            `PANEL RESPONSES:\n${panelSection}\n\n` +
            `Produce ONLY valid JSON with these fields:\n` +
            `- consensus: string[] — points most/all models agree on\n` +
            `- contradictions: {topic:string, stances:{model:string,stance:string}[]}[]\n` +
            `- partial_coverage: {models:string[], point:string}[]\n` +
            `- unique_insights: {model:string, insight:string}[]\n` +
            `- blind_spots: string[] — angles no model addressed\n\n` +
            `Output ONLY the JSON object, no markdown fences.`;

          // Build judge body: replace messages with the judge prompt, always non-streaming
          const judgeMessages = [
            ...((bodyObj.messages as unknown[]) || []).slice(0, -1), // prior history minus last user turn
            { role: 'user', content: judgePromptText },
          ];
          const judgeBodyObj = { ...bodyObj, messages: judgeMessages, stream: false };

          const judgeAttempt = await buildRouteAttempt(plan.judge.modelName, plan.judge.route, judgeBodyObj);
          const judgeAttemptWithDepth = {
            ...judgeAttempt,
            request: new Request(judgeAttempt.request.url, {
              method: judgeAttempt.request.method,
              headers: new Headers({ ...Object.fromEntries(judgeAttempt.request.headers.entries()), 'x-fusion-depth': '1' }),
              body: judgeAttempt.request.body,
              duplex: 'half',
            } as RequestInit),
          };

          try {
            const judgeResp = await runAttempt(judgeAttemptWithDepth);
            const judgeJson = await readResponseJson(judgeResp, judgeAttemptWithDepth.targetUrl);
            if (judgeJson) {
              const judgeText = extractResponseText(judgeJson);
              // Strip optional markdown code fences
              const stripped = judgeText.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim();
              analysis = JSON.parse(stripped) as Record<string, unknown>;
              logger.info(requestId, `Fusion judge complete for alias ${plan.alias}`);
            }
          } catch (e) {
            // A cap breach, a spill failure or a §5.9 refusal is the proxy's own
            // limit, not a judge failure, and must not be degraded into a
            // successful-looking answer (rule #8).
            if (e instanceof ClaudeProxyError) throw e;
            logger.warn(requestId, `Fusion judge failed: ${(e as Error).message}`);
            if (options.judge_required) {
              throw new Error(`judge_failed: ${(e as Error).message}`);
            }
            // degrade: analysis stays null, synthesis will use raw panel
          }
        }

        // ---- Stage 3: Synthesis ----
        let synthPromptText: string;
        if (analysis) {
          synthPromptText =
            `You are writing the final answer for the user.\n\n` +
            `ORIGINAL PROMPT: ${userPrompt}\n\n` +
            `STRUCTURED ANALYSIS FROM EXPERT PANEL:\n${JSON.stringify(analysis, null, 2)}\n\n` +
            `Instructions: Lead with consensus as the confident baseline. Present contradictions ` +
            `as nuanced disagreement with attribution. Include partial_coverage points with caveats. ` +
            `Highlight unique_insights as minority/expert perspectives. Explicitly address blind_spots. ` +
            `Write naturally — do not list the JSON fields.`;
        } else {
          // Degraded: no judge analysis; synthesise from raw panel responses
          const panelSection = panelTexts
            .map(p => `--- MODEL: ${p.model} ---\n${p.text}`)
            .join('\n\n');
          synthPromptText =
            `You are writing the final answer for the user.\n\n` +
            `ORIGINAL PROMPT: ${userPrompt}\n\n` +
            `PANEL RESPONSES (no structured analysis available):\n${panelSection}\n\n` +
            `Synthesise the above into a single coherent answer for the user.`;
        }

        const synthMessages = [
          ...((bodyObj.messages as unknown[]) || []).slice(0, -1),
          { role: 'user', content: synthPromptText },
        ];
        const synthBodyObj = { ...bodyObj, messages: synthMessages };
        // stream: pass through from the original request for the synth (client-visible) stage
        const synthAttempt = await buildRouteAttempt(plan.synth.modelName, plan.synth.route, synthBodyObj);
        const synthAttemptWithDepth = {
          ...synthAttempt,
          request: new Request(synthAttempt.request.url, {
            method: synthAttempt.request.method,
            headers: new Headers({ ...Object.fromEntries(synthAttempt.request.headers.entries()), 'x-fusion-depth': '1' }),
            body: synthAttempt.request.body,
            duplex: 'half',
          } as RequestInit),
        };

        let synthResp = await runAttempt(synthAttemptWithDepth);

        // Attach fusion_metadata to non-streaming responses when expose_metadata is true
        if (options.expose_metadata && !bodyObj.stream) {
          const synthContentType = synthResp.headers.get('content-type') || '';
          if (synthContentType.includes('application/json') && synthResp.body) {
            // §5.7: the metadata read must not cost a second copy of the
            // synthesis body. `resp.clone().json()` holds every remaining byte
            // while it parses, so an image answer pays for its whole base64
            // payload twice. The body goes through the same bounded receive as
            // every other response (spilled past `threshold_bytes`, capped by
            // `max_response_bytes`) and the client's copy is streamed back out
            // of that spool.
            const received = await receiveResponseBody(synthResp.body);
            // §5.9 byte admission, opt-in via `max_materialized_body_bytes`: the
            // parse below is the materialization the budget is for. The charge is
            // the received byte count, never a `Content-Length` guess. A refusal
            // must leave neither bytes on disk nor a reservation (rule #8).
            // Response class: this read can run while a non-ref request still
            // holds its own reservation through the attempt loop, so it must not
            // queue behind waiting request bodies (see spool-admission.ts).
            let lease: AdmissionLease;
            try {
              lease = await admitResponseMaterialization(received.size, request.signal);
            } catch (error) {
              await received.release();
              throw error;
            }
            let synthText: string;
            try {
              synthText = await received.readText();
            } catch (error) {
              // A spill read failure is the proxy's own fault, not the model's
              // answer, and must free the spill before it propagates (rule #8).
              await received.release();
              throw error;
            } finally {
              // The materialized text is all this scope needs, so §5.9's
              // "release before network streaming" holds, as on the request path.
              lease.release();
            }
            let synthJson: Record<string, unknown> | null = null;
            try {
              synthJson = JSON.parse(synthText) as Record<string, unknown>;
            } catch {
              // Advertised as JSON but is not: the synthesis answer is forwarded
              // unchanged and no metadata is attached to it.
            }
            if (synthJson) {
              const metadata = {
                router: 'fusion',
                fusion_metadata: {
                  alias: plan.alias,
                  panel_models: plan.panel.map(p => p.modelName),
                  judge_model: plan.judge?.modelName ?? null,
                  synth_model: plan.synth.modelName,
                  panel_errors: panelErrors,
                  analysis_present: analysis !== null,
                },
              };
              const enriched = { ...synthJson, ...metadata };
              // Adding fusion_metadata changes the body size, so the upstream
              // Content-Length is stale and would truncate the client read.
              // Drop it and let the runtime recompute it for the new body.
              const enrichedHeaders = new Headers(synthResp.headers);
              enrichedHeaders.delete('content-length');
              // The client is handed the rebuilt JSON rather than the spool, so
              // the spill and its reservation are freed here instead of leaked.
              await received.release();
              return new Response(JSON.stringify(enriched), {
                status: synthResp.status,
                headers: enrichedHeaders,
              });
            }
            // The body was consumed into the spool, so the client's copy is
            // streamed back out of it.
            synthResp = new Response(received.readStream(), synthResp);
          }
        }

        return synthResp;
      };

      const runAttempt = async (attempt: RouteAttempt): Promise<Response> => {
        let attemptRequest = attempt.request;
        const attemptTargetUrl = attempt.targetUrl;
        const attemptHandlerType = attempt.handlerType;
        const attemptModelId = attempt.modelId;
        const attemptClientModel = attempt.clientModel;
        const attemptUpstreamMode = attempt.upstreamMode;
        const attemptForceStreaming = attempt.forceStreaming;
        let attemptAuthHeaders = attempt.authHeaders;
        const attemptRoute = attempt.route;

        // request_ingress: apply transforms to the inbound body before any handler sees it.
        if (attemptRoute && attemptRoute.transforms.length > 0) {
          // §5.1/§5.7: the attempt body is received through the request-side
          // spool, not `attemptRequest.clone().text()`. A clone tees the body, so
          // the branch nobody reads stays resident for as long as the read runs —
          // a second full copy of a body that may carry an image, which is exactly
          // what §5.7 rules out. The receive consumes the body in place: this block
          // rebuilds the request from the transformed body below, so the original
          // is never read again.
          //
          // No declared length is passed — the `Content-Length` on a request the
          // proxy has already rebuilt describes an earlier body, and §5.1 makes a
          // declared length a hint only. In practice `max_request_bytes` cannot
          // fire here (the body was bounded at ingress, and re-serialization adds
          // a model name), but the read is bounded either way. §5.9 is not charged
          // again: the request's own ingress lease already covers this
          // materialization of the same bytes, so a second charge inside that
          // lifetime would double-count them.
          const received = await receiveIngressBody(attemptRequest.body);
          let bodyText: string;
          try {
            bodyText = await received.readText();
          } finally {
            // Every terminal path: a spill left behind holds `max_total_bytes`
            // that nothing else can reclaim (rule #8).
            await received.release();
          }
          let parsedBody: Record<string, unknown>;
          try { parsedBody = JSON.parse(bodyText); } catch { parsedBody = {}; }
          const hookCtx: HookContext = {
            hook: 'request_ingress',
            route: attemptRoute,
            upstreamMode: attemptUpstreamMode || 'openai-completions',
            clientModel: (parsedBody.model as string) || attemptModelId || 'unknown',
            requestId,
            streaming: parsedBody.stream === true,
            logger,
          };
          const transformed = runHook('request_ingress', { body: parsedBody, headers: attemptAuthHeaders }, hookCtx);
          // Builtins/ops mutate `body` in place, so `transformed.body` keeps the
          // same reference as `parsedBody` — an identity check can't detect the
          // change. Rebuild from the (possibly mutated) body; a large result gets
          // its own attempt spill rather than a retained string.
          const transformedBody = await createJsonEgressBody(transformed.body, 'att-');
          attemptRequest = new Request(attemptRequest.url, {
            method: attemptRequest.method,
            headers: attemptRequest.headers,
            body: transformedBody.body,
            ...(transformedBody.spilled ? { duplex: 'half' } : {}),
          } as RequestInit);
          attemptAuthHeaders = transformed.headers;
        }

        // Debug: one line per request showing the resolved transform sets and per-hook op counts.
        if (attemptRoute && attemptRoute.transforms.length > 0) {
          const transformsLine = formatTransformsDebug(attemptRoute.transforms);
          if (transformsLine) logger.debug(requestId, transformsLine);
        }

        // Debug log routing info for test model requests (LOG_LEVEL=debug)
        if (path === '/v1/messages' && env.LOG_LEVEL === 'debug') {
          // §5.1/§5.7: the dump reads the attempt body through the request-side
          // spool, not through `attemptRequest.clone()`. A clone tees the body,
          // so the branch the dump never reads stays resident in RAM for as long
          // as the read runs — a second full copy of a body nothing else bounds
          // but `max_request_bytes`, and with spooling off that body still holds
          // the image inline. Consuming it needs the request handed back a stream
          // over the spill, the same idiom as the ingress receive above, so the
          // handler below sends exactly the bytes the dump logged.
          //
          // No declared length is passed — the request has been re-serialized at
          // least once, so its `Content-Length` describes an earlier body — and
          // §5.9 is not charged again: this materialization is of bytes the
          // request's own ingress lease already covers.
          let debugBodyText: string;
          try {
            const received = await receiveIngressBody(attemptRequest.body);
            try {
              debugBodyText = await received.readText();
              attemptRequest = new Request(attemptRequest, { body: received.readStream(), duplex: 'half' } as RequestInit);
            } catch (error) {
              // The body is gone either way, so nothing downstream can read it:
              // return the spill rather than hold the budget for a request that
              // is about to be refused.
              await received.release();
              throw error;
            }
          } catch (error) {
            // The failed receive consumed the body, so the request can no longer
            // be forwarded: the refusal is the client's answer, not a footnote
            // in the dump (rule #8).
            logger.warn(requestId, `Request body not available for the debug log: ${(error as Error).message}`);
            return createEndpointErrorResponse(error as Error, path, requestId);
          }
          try {
            const { writeFileSync } = await import('fs');
            writeFileSync(join(tmpdir(), 'test_model.log'),
              `[${new Date().toISOString()}] proxy routing\n` +
              `path: ${path}\n` +
              `targetUrl: ${attemptTargetUrl}\n` +
              `upstreamMode: ${attemptUpstreamMode}\n` +
              `modelId: ${attemptModelId}\n` +
              `handlerType: ${attemptHandlerType}\n` +
              `authHeaders: ${JSON.stringify(Object.keys(attemptAuthHeaders))}\n` +
              `request body:\n${JSON.stringify(JSON.parse(debugBodyText), null, 2)}\n`,
            );
          } catch (_e) {
            // The dump is best-effort: a body that will not parse writes the
            // failure instead of the record, and a failure to write *that* is
            // reported rather than dropped (rule #8).
            try {
              const { writeFileSync } = await import('fs');
              writeFileSync(join(tmpdir(), 'test_model.log'), `[${new Date().toISOString()}] proxy routing - failed to log request body: ${(_e as Error).message}\n`);
            } catch (writeError) {
              logger.debug(requestId, `Debug log unavailable: ${(writeError as Error).message}`);
            }
          }
        }

        // Route to appropriate handler
        let response: Response;

        // Build conversionOptions once for all handlers that need it
        // (messages, interactions, generateContent — anything that may go
        // through openai-completions and strip thinking → reasoning_effort).
        const conversionOptions: ThinkingConversionOptions = {};
        {
          const general = proxyConfig.general;
          const low = general?.budget_to_effort_low;
          if (low !== undefined && low !== '') {
            const val = parseInt(String(low));
            if (!isNaN(val)) conversionOptions.budget_to_effort_low = val;
          }
          const medium = general?.budget_to_effort_medium;
          if (medium !== undefined && medium !== '') {
            const val = parseInt(String(medium));
            if (!isNaN(val)) conversionOptions.budget_to_effort_medium = val;
          }
          const high = general?.budget_to_effort_high;
          if (high !== undefined && high !== '') {
            const val = parseInt(String(high));
            if (!isNaN(val)) conversionOptions.budget_to_effort_high = val;
          }
        }

        switch (attemptHandlerType) {
          case 'models':
            // Check if Anthropic model discovery is enabled (gate)
            if (isAnthropicModelDiscoveryEnabled(env as unknown as Record<string, unknown>)) {
              // Use Anthropic model discovery handler: 3s timeout, redirect=error, filter, forward both auth headers
              response = await handleAnthropicModelsDiscovery(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, logger, env as unknown as Record<string, unknown>);
            } else {
              response = await handleModelsRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, logger, env as unknown as Record<string, unknown>, configuredModelIds);

              // Claude Code clients (UA 'claude-cli' or 'claude-code') get the
              // Anthropic model-list shape: id / display_name / optional
              // description, filtered to claude/anthropic ids per the gateway
              // model-discovery spec.
              const userAgent = request.headers.get('user-agent') || '';
              if (userAgent.includes('claude-cli') || userAgent.includes('claude-code')) {
                try {
                  const body: any = await response.json();
                  // Transform OpenAI response to Anthropic format
                  if (body.object === 'list' && Array.isArray(body.data)) {
                    const anthropicModels = body.data
                      .map((model: any) => {
                        const mapped = toAnthropicModel(model);
                        if (!mapped) return null;
                        return {
                          ...mapped,
                          type: 'model',
                          created_at: typeof model.created === 'number' ? new Date(model.created * 1000).toISOString() : undefined,
                        };
                      })
                      .filter((model: any) => model !== null && isAnthropicModelId(model.id));
                    const transformedResponse = {
                      data: anthropicModels,
                      first_id: anthropicModels[0]?.id || '',
                      last_id: anthropicModels[anthropicModels.length - 1]?.id || '',
                      has_more: false,
                    };
                    response = new Response(JSON.stringify(transformedResponse), {
                      status: response.status,
                      headers: {
                        'Content-Type': 'application/json',
                        'x-request-id': requestId,
                      },
                    });
                  }
                } catch {
                  // If transformation fails, return original response
                }
              }
            }
            break;

          case 'token-counting':
            response = await handleTokenCountingRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, env, logger, attemptRoute);
            break;

          case 'messages':
            if (attemptUpstreamMode === 'anthropic-messages') {
              response = await handleClaudeRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, attemptRoute);
            } else if (attemptUpstreamMode === 'gemini-interactions') {
              response = await handleGeminiInteractionsForMessages(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, attemptRoute);
            } else if (attemptUpstreamMode === 'gemini-generatecontent') {
              response = await handleGeminiRequestForMessages(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, attemptRoute);
            } else {
              // covers openai-completions and openai-responses
              response = await handleMessagesRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, conversionOptions, attemptUpstreamMode, attemptRoute);
            }
            break;

          case 'interactions':
            if (attemptUpstreamMode === 'gemini-interactions') {
              response = await handleNativeInteractionsRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, attemptRoute);
            } else if (attemptUpstreamMode === 'gemini-generatecontent') {
              response = await handleGeminiRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, attemptRoute);
            } else {
              response = await handleOpenAIRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, attemptForceStreaming, conversionOptions, attemptUpstreamMode, attemptRoute);
            }
            break;

          case 'generateContent':
            if (attemptUpstreamMode === 'gemini-interactions') {
              response = await handleGeminiInteractionsGenerateContentRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, attemptRoute);
            } else if (attemptUpstreamMode === 'gemini-generatecontent') {
              response = await handleGeminiRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, attemptRoute);
            } else {
              response = await handleOpenAIRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, attemptForceStreaming, conversionOptions, attemptUpstreamMode, attemptRoute);
            }
            break;

          case 'responses':
            response = await handleResponsesRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, attemptUpstreamMode, attemptRoute);
            break;

          case 'responses-input-tokens':
            response = await handleResponsesInputTokensRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, attemptUpstreamMode, attemptRoute);
            break;

          case 'responses-compact':
            response = await handleResponsesCompactRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, attemptModelId, env, logger, attemptUpstreamMode, attemptRoute);
            break;

          case 'chat-completions':
            response = await handleChatCompletionsPassthrough(
              attemptRequest, attemptTargetUrl, attemptAuthHeaders,
              requestId, logger, env, attemptModelId, attemptUpstreamMode, attemptRoute
            );
            break;

          case 'embeddings':
            response = await handleEmbeddingsRequest(attemptRequest, attemptTargetUrl, attemptAuthHeaders, requestId, logger, env, attemptUpstreamMode);
            break;

          default:
            throw new Error(`Unsupported handler type: ${attemptHandlerType}`);
        }

        // §5.7 SSE egress: frame one event at a time before the response
        // consumers below see the stream, so an event past `threshold_bytes`
        // spills instead of accumulating in their buffers, and one past
        // `max_response_bytes` fails explicitly instead of streaming unbounded.
        // Gated on `[spool] enabled`: with spooling off the relay is the
        // upstream bytes unframed.
        if (response.ok && response.body && getSpoolConfig().enabled) {
          const streamContentType = response.headers.get('content-type') || '';
          if (streamContentType.includes('text/event-stream')) {
            response = new Response(streamResponseEvents(response.body), response);
          }
        }

        if (attemptModelId) {
          if (response.status >= 400) {
            recordModelFailedRequest(attemptModelId);
          } else {
            recordModelStat(attemptModelId);
          }
          recordModelTiming(attemptModelId, Date.now() - requestStartTime);
        }
        recordResponseUpstream(attemptTargetUrl);
        recordResponseStatusCodeToEndpoint(response.status);

        if (response.ok && attemptModelId) {
          const contentType = response.headers.get('content-type') || '';
          if (contentType.includes('application/json')) {
            // §5.7: the stats read must not cost a second copy of the body.
            // `response.clone().json()` does — a clone holds every remaining
            // byte while it is parsed, so an image response pays for its whole
            // base64 payload twice. With the spool on, the body goes through the
            // same bounded receive path as every other response (spilled past
            // `threshold_bytes`, capped by `max_response_bytes`) and the client's
            // copy is streamed back out of that spool at its own pace.
            let payload: unknown;
            let havePayload = false;
            if (getSpoolConfig().enabled && response.body) {
              const received = await receiveResponseBody(response.body);
              // §5.9 byte admission, opt-in via `max_materialized_body_bytes`:
              // the parse below is the materialization the budget is for. The
              // charge is the received byte count, never a `Content-Length`
              // guess. A refusal must leave neither bytes on disk nor a
              // reservation (rule #8). Response class: this read can run while
              // a non-ref request still holds its own reservation through the
              // attempt loop, so it must not queue behind waiting request
              // bodies — that is hold-and-wait (see spool-admission.ts).
              let lease: AdmissionLease;
              try {
                lease = await admitResponseMaterialization(received.size, request.signal);
              } catch (error) {
                await received.release();
                throw error;
              }
              try {
                payload = JSON.parse(await received.readText());
                havePayload = true;
              } catch {
                // Advertised as JSON but is not: the bytes are forwarded as they
                // are and no stats are read from them.
              } finally {
                // The materialized text is unreachable once this scope ends and
                // the client has not been handed the body yet, so §5.9's "release
                // before network streaming" holds, as on the request path. The
                // spool becomes the stream's.
                lease.release();
              }
              response = new Response(received.readStream(), response);
            } else {
              try {
                payload = await response.clone().json();
                havePayload = true;
              } catch {
                // ignore stats extraction failures
              }
            }
            if (havePayload) {
              try {
                const usage = extractUsageFromResponsePayload(payload);
                if (usage) {
                  attemptOutputTokens = usage.output_tokens;
                  recordModelUsage(attemptModelId, usage);
                  if (modelUsageRecordUrl) {
                    recordModelUsageToRemote(
                      modelUsageRecordUrl,
                      buildModelUsageRecordPayload(
                        requestId, path, endpointUserKey, attemptModelId, usage, response.status,
                        modelUsageRecordBody ? payload : undefined,
                      ),
                      logger,
                      modelUsageOneTimeAuthCode,
                      sidecarForwardedHeaders,
                    );
                  }
                  if (compositeAliasName && usage.total_tokens) {
                    recordCompositeTokenUsage(compositeAliasName, attemptModelId, usage.total_tokens);
                  }
                }
                const toolNames = extractToolNamesFromResponsePayload(payload);
                recordUpstreamResponseToolNames(toolNames, attempt.agent);
              } catch {
                // ignore stats extraction failures
              }
            }
          } else if (contentType.includes('text/event-stream')) {
            // For streaming responses, intercept the SSE stream to capture token usage
            // from Claude SSE events (message_start.usage.input_tokens,
            // message_delta.usage.output_tokens)
            const usageStream = createUsageTrackingTransformStream(
              attemptModelId,
              compositeAliasName,
              modelUsageRecordUrl
                ? (usage, responseBody) => {
                  attemptOutputTokens = usage.output_tokens;
                  recordModelUsageToRemote(
                    modelUsageRecordUrl,
                    buildModelUsageRecordPayload(
                      requestId, path, endpointUserKey, attemptModelId, usage, 200,
                      modelUsageRecordBody ? responseBody : undefined,
                    ),
                    logger,
                    modelUsageOneTimeAuthCode,
                    sidecarForwardedHeaders,
                  );
                }
                : (usage) => { attemptOutputTokens = usage.output_tokens; },
              modelUsageRecordBody,
            );
            const toolStream = createResponseToolTrackingTransformStream((names, agent) => recordUpstreamResponseToolNames(names, agent), attempt.agent);
            response = new Response(response.body!.pipeThrough(usageStream).pipeThrough(toolStream), response);
          }
        } else if (attemptModelId) {
          // Non-2xx upstream response: record it to the remote stats service
          // with zero usage and the real status, so the collector sees failed
          // requests too. When record_response_body is on, attach the constructed error
          // body (best-effort parse for JSON; raw text otherwise).
          if (modelUsageRecordUrl) {
            let errorBody: unknown;
            if (modelUsageRecordBody) {
              const ct = response.headers.get('content-type') || '';
              const isJson = ct.includes('application/json');
              if (getSpoolConfig().enabled && response.body) {
                // §5.7: same bounded receive as the success-side stats read
                // above — an error body can be large too, and `clone()` would
                // hold a second copy of it while it is parsed. The client still
                // has to receive this error, so the spill goes back under the
                // response instead of being released here; the error status and
                // headers are carried over unchanged.
                const received = await receiveResponseBody(response.body);
                let lease: AdmissionLease;
                try {
                  lease = await admitResponseMaterialization(received.size, request.signal);
                } catch (error) {
                  await received.release();
                  throw error;
                }
                let text: string;
                try {
                  text = await received.readText();
                } catch (error) {
                  await received.release();
                  throw error;
                } finally {
                  lease.release();
                }
                try {
                  errorBody = isJson ? JSON.parse(text) : text;
                } catch {
                  // Advertised as JSON but is not: recorded without a body, as
                  // the clone-and-parse did before. The client's copy is intact.
                }
                response = new Response(received.readStream(), response);
              } else {
                try {
                  errorBody = isJson ? await response.clone().json() : await response.clone().text();
                } catch {
                  errorBody = undefined;
                }
              }
            }
            const zeroUsage = {
              input_tokens: 0,
              cached_tokens: 0,
              cache_written_tokens: 0,
              output_tokens: 0,
              total_tokens: 0,
            };
            recordModelUsageToRemote(
              modelUsageRecordUrl,
              buildModelUsageRecordPayload(
                requestId, path, endpointUserKey, attemptModelId, zeroUsage, response.status,
                errorBody,
              ),
              logger,
              modelUsageOneTimeAuthCode,
              sidecarForwardedHeaders,
            );
          }
        }

        // SSE keep-alive: inject `: ping` comment lines when the upstream goes
        // silent (Claude Code aborts a stream after 5 min without bytes).
        // Applied centrally here so every streaming path (native pass-through,
        // converters, SDK handler) is covered. The PII-restore and usage/tool
        // tracking transforms treat comment lines as opaque bytes.
        if (response.ok) {
          const sseContentType = response.headers.get('content-type') || '';
          if (sseContentType.includes('text/event-stream') && response.body) {
            response = new Response(wrapSseStreamWithKeepAlive(response.body), response);
          }
        }

        // response_egress: apply header + body transforms on the response going back to the client.
        if (attemptRoute && attemptRoute.transforms.length > 0) {
          // Re-read content-type after any streaming filter pipes applied above.
          const writeoutContentType = response.headers.get('content-type') || '';
          const writeoutCtx: HookContext = {
            hook: 'response_egress',
            route: attemptRoute,
            upstreamMode: attemptUpstreamMode || 'openai-completions',
            clientModel: attemptClientModel || attemptModelId || 'unknown',
            requestId,
            streaming: writeoutContentType.includes('text/event-stream'),
            logger,
            status: response.status,
            signal: request.signal,
          };

          // Body ops: buffered JSON rewrite (mirrors applyAfterUpstream shape).
          // Note: stats extraction above already read the body. With the spool on
          // it re-wrapped that read as `response` (§5.7), so what this consumes is
          // that body, not a second read of the upstream stream — and that consume
          // is bounded by the same receive, so `max_response_bytes` bounds this
          // read too.
          // For streams: skip buffered JSON rewrite (would break streaming) and
          // let pipeEventTransformer handle per-event rewriting below.
          if (!writeoutCtx.streaming) {
            response = await applyWriteoutBody(response, writeoutCtx);
          }

          // SSE per-event rewrite: only when no JSON body ops changed the
          // response and content is still a stream. applyWriteoutBody is a no-op
          // for non-JSON, so response.body is intact.
          const responseContentType = response.headers.get('content-type') || '';
          if (response.body && responseContentType.includes('text/event-stream')) {
            const evtStream = pipeEventTransformer(response.body, writeoutCtx);
            if (evtStream) {
              response = new Response(evtStream, {
                status: response.status,
                statusText: response.statusText,
                headers: sanitizeUpstreamResponseHeaders(response),
              });
            }
          }

          // Header ops: also wired centrally here (run before body so headers
          // shape the new Response). Seed with sanitized headers so transforms
          // never observe a stale content-encoding from a decompressed body.
          const responseHeaders: Record<string, string> = {};
          sanitizeUpstreamResponseHeaders(response).forEach((v, k) => { responseHeaders[k] = v; });
          const { headers: transformedHeaders } = runHook('response_egress', { body: {}, headers: responseHeaders }, writeoutCtx);
          if (transformedHeaders !== responseHeaders) {
            const newHeaders = new Headers(transformedHeaders);
            response = new Response(response.body, { status: response.status, statusText: response.statusText, headers: newHeaders });
          }
        }

        return response;
      };

      /** Parse a `Retry-After` header (delta-seconds or HTTP-date) into ms, or undefined. */
      const parseRetryAfterMs = (response: Response | undefined): number | undefined => {
        const raw = response?.headers.get('retry-after');
        if (!raw) return undefined;
        const seconds = Number(raw);
        if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
        const dateMs = Date.parse(raw);
        return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : undefined;
      };

      // ---- Remote target-retry failover ladder (auth `targets[]` override) ----
      // Each rung is a self-contained descriptor, so no config resolution is
      // involved. Axis 1 advances to the next rung on a retryable outcome
      // (429 / 5xx); axis 2 re-hits the SAME rung on an explicit `retry_on`
      // status. An exhausted ladder surfaces the last failure in its original
      // form — a returned Response (chat-completions/embeddings handlers have
      // nothing to throw) is returned verbatim; a thrown error is rethrown so
      // the outer catch applies the usual error path. See
      // docs/plan-remote-target-retry-dispatch.md.
      const runTargetLadder = async (
        entries: RemoteTargetDescriptor[],
        bodyObj: Record<string, unknown>,
      ): Promise<Response> => {
        // Auth-response one-time code is the base each rung's own otac overrides.
        const baseOtac = modelUsageOneTimeAuthCode;
        let lastOutcome: AttemptOutcome | undefined;

        /**
         * Drop a response the ladder will not hand to the client. Its body may be
         * a §5.7 spill, and an unread spill keeps its disk reservation (and file)
         * until the startup sweep — a process-wide budget the rest of the run
         * pays for. Cancelling the stream is what releases it, so the drop is
         * explicit rather than an abandonment.
         */
        const discardOutcome = async (outcome: AttemptOutcome | undefined): Promise<void> => {
          if (!outcome?.response?.body) return;
          try {
            await outcome.response.body.cancel();
          } catch (error) {
            logger.warn(requestId, `Target ladder: could not release a discarded response body: ${(error as Error).message}`);
          }
        };

        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          // A rung's own `retry` overrides the `[remote]` default for this rung only.
          const maxTargetRetries = entry.retry ?? proxyConfig.remote?.max_target_retries ?? DEFAULT_MAX_TARGET_RETRIES;
          const route = descriptorToRoute(entry, proxyConfig);
          modelUsageOneTimeAuthCode = entry.otac ?? baseOtac;
          let attempt = await buildRouteAttempt(entry.target, route, bodyObj);
          let outcome: AttemptOutcome | undefined;

          // Axis 2: same-target retry (retry_on).
          for (let n = 0; n <= maxTargetRetries; n++) {
            if (attempt.modelId) failedModelId = attempt.modelId;
            try {
              outcome = outcomeFromResponse(await runAttempt(attempt));
            } catch (error) {
              outcome = outcomeFromError(error);
              // runAttempt's stats block only fires for returned Responses;
              // record the thrown case here so a dead rung is still counted
              // (mirrors the composite loop's catch).
              if (attempt.modelId) {
                recordModelFailedRequest(attempt.modelId);
                modelFailureRecorded = true;
              }
            }
            logger.debug(requestId, `Target ladder: ${entry.target}@${entry.base} attempt ${n + 1}/${maxTargetRetries + 1} -> ${outcome.status}`);

            if (outcome.ok) return outcome.response as Response;

            if (n >= maxTargetRetries || !entry.retry_on?.includes(outcome.status)) break;

            await discardOutcome(outcome); // re-hitting the same rung
            const retryAfterMs = parseRetryAfterMs(outcome.response);
            const backoffMs = Math.min(250 * 2 ** n, 2000);
            const waitMs = retryAfterMs !== undefined ? Math.min(retryAfterMs, 2000) : backoffMs;
            if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
            attempt = await buildRouteAttempt(entry.target, route, bodyObj); // Request bodies are single-use
          }

          lastOutcome = outcome;
          // Axis 1: advance to the next rung only on a retryable status.
          if (!outcome || !isRetryableOutcome(outcome)) break;
          if (i < entries.length - 1) {
            logger.warn(requestId, `Target ladder: ${entry.target}@${entry.base} returned ${outcome.status}; trying next target ${entries[i + 1].target}`);
            await discardOutcome(outcome); // this rung is superseded, not surfaced
          }
        }

        if (lastOutcome?.response) return lastOutcome.response;
        throw lastOutcome?.error ?? new ClaudeProxyError('All auth targets failed', 502, 'upstream_error');
      };

      // ---- Remote target-retry ladder dispatch ----
      // The override owns routing for this request: no composite attempts were
      // built (the routing block short-circuited), so the ladder runs here and
      // applies the post-response pipeline itself — same three steps the two
      // existing call sites apply, or override requests would silently lose
      // PII restoration / CORS / timing.
      if (useAuthLadder) {
        const ladderResponse = await runTargetLadder(authTargets, routeBody as Record<string, unknown>);
        recordRequestTiming(path, Date.now() - requestStartTime);
        return applyCorsHeaders(await restorePrivacyResponse(ladderResponse, piiMapping, requestId, logger, request.signal), request, env);
      }

      // ---- Fusion dispatch ----
      const _fusionPlan = (request as any)._fusionPlan as FusionPlan | undefined;
      const _fusionBody = (request as any)._fusionBody as Record<string, unknown> | undefined;
      if (_fusionPlan && _fusionBody) {
        const fusionResp = await runFusion(_fusionPlan, _fusionBody);
        recordRequestTiming(path, Date.now() - requestStartTime);
        return applyCorsHeaders(await restorePrivacyResponse(fusionResp, piiMapping, requestId, logger, request.signal), request, env);
      }

      if (compositeAttempts && compositeAttempts.length > 0) {
        let lastError: unknown;
        for (let i = 0; i < compositeAttempts.length; i++) {
          const attempt = compositeAttempts[i];
          const attemptStartMs = Date.now();
          attemptOutputTokens = undefined;
          try {
            logger.info(requestId, `${new URL(attempt.request.url).pathname},${scheduleAliasName ?? compositeAliasName ?? attempt.modelId},${attempt.targetUrl}`);
            let response = await runAttempt(attempt);
            // Agent-signal history (§3): record the outcome per (client, agent, model)
            // and mark the response end so a chained Codex/pi request can derive the tool stall.
            // Recorded when the body finishes (not at headers) so streams are timed correctly;
            // a returned non-OK response is final here (no retry) and counts as a failure.
            if (compositeAgentSignals) {
              const signals = compositeAgentSignals;
              const responseOk = response.ok;
              response = wrapResponseOnBodyEnd(response, (end) => {
                const history = getAgentModelHistory();
                if (end !== 'cancelled') {
                  recordAgentModelOutcome(history, signals, attempt.compositeTargetName ?? attempt.modelId ?? 'unknown', responseOk && end === 'complete', Date.now() - attemptStartMs, attemptOutputTokens);
                }
                if (signals.conversationKey) {
                  history.noteResponseEnd(signals.conversationKey, Date.now());
                }
              });
            }
            // Gradual share recovery: a successful primary or fallback attempt
            // doubles its effective share back toward the configured value
            // (symmetric with the halving on failure), so a healthy-again
            // target regains traffic instead of staying decayed until restart.
            if (attempt.compositeTargetConfig && compositeAliasName && attempt.compositeTargetName) {
              const isPrimary = attempt.compositeTargetConfig.primary === true;
              const fallbackNum = attempt.compositeTargetConfig.fallback;
              const isFallback = typeof fallbackNum === 'number' && fallbackNum > 0;
              if (isPrimary || isFallback) {
                const configuredShare = getConfiguredCompositeShare(attempt.compositeTargetConfig);
                const { previous, next } = recoverEffectiveCompositeShare(compositeAliasName, attempt.compositeTargetName, configuredShare);
                if (next > previous) {
                  const role = isPrimary ? 'primary' : `fallback(${fallbackNum})`;
                  logger.info(requestId, `Composite ${role} ${compositeAliasName}.${attempt.compositeTargetName} succeeded; effective share ${previous} -> ${next} (cap ${configuredShare})`);
                }
              }
            }
            recordRequestTiming(path, Date.now() - requestStartTime);
            return applyCorsHeaders(await restorePrivacyResponse(response, piiMapping, requestId, logger, attempt.request.signal), attempt.request, env);
          } catch (error) {
            lastError = error;
            // Agent-signal history: failed samples are counted per model but
            // excluded from the latency means (plan §3, outlier poisoning).
            if (compositeAgentSignals) {
              recordAgentModelOutcome(getAgentModelHistory(), compositeAgentSignals, attempt.compositeTargetName ?? attempt.modelId ?? 'unknown', false, Date.now() - attemptStartMs);
            }
            // Transport errors (DNS / refused / TLS / abort) arrive as plain
            // Error and would skip the share-decay branch below (which only
            // matches ClaudeProxyError). Classify up-front so a dead target
            // still gets penalized, and so the decay log line has a real
            // status (502/504) instead of '-'. The raw error is preserved on
            // lastError so the outer catch still sees the original message.
            const classifiedError = error instanceof ClaudeProxyError
              ? error
              : (classifyTransportError(error) ?? error);
            if (attempt.modelId) {
              failedModelId = attempt.modelId;
              recordModelFailedRequest(attempt.modelId);
              modelFailureRecorded = true;
            }
            if (classifiedError instanceof ClaudeProxyError && compositeAliasName && attempt.compositeTargetName && attempt.compositeTargetConfig) {
              const isPrimary = attempt.compositeTargetConfig.primary === true;
              const fallbackNum = attempt.compositeTargetConfig.fallback;
              const isFallback = typeof fallbackNum === 'number' && fallbackNum > 0;
              if (isPrimary || isFallback) {
                const configuredShare = getConfiguredCompositeShare(attempt.compositeTargetConfig);
                const { previous, next, floor } = decayEffectiveCompositeShare(compositeAliasName, attempt.compositeTargetName, configuredShare);
                const role = isPrimary ? 'primary' : `fallback(${fallbackNum})`;
                logger.warn(requestId, `Composite ${role} ${compositeAliasName}.${attempt.compositeTargetName} returned ${classifiedError.status}; effective share ${previous} -> ${next} (floor ${floor})`);
              }
            }
            if (i < compositeAttempts.length - 1) {
              logger.warn(requestId, `Composite attempt ${i + 1}/${compositeAttempts.length} failed for model=${attempt.modelId}: ${(error as Error).message}; retrying next candidate`);
            }
          }
        }
        throw (lastError as Error);
      }

      failedModelId = modelId;
      const response = await runAttempt({
        request,
        targetUrl,
        handlerType,
        modelId,
        clientModel: clientRequestedModel,
        upstreamMode,
        forceStreaming,
        authHeaders: modelAuthHeaders,
        agent,
        route: outerRoute,
      });

      // Apply CORS headers
      recordRequestTiming(path, Date.now() - requestStartTime);
      return applyCorsHeaders(await restorePrivacyResponse(response, piiMapping, requestId, logger, request.signal), request, env);

    } catch (error) {
      // Handle errors without exposing sensitive info. The envelope follows the
      // client-facing endpoint family, independently of the upstream wire mode.
      if (!modelFailureRecorded && failedModelId) {
        recordModelFailedRequest(failedModelId);
      }
      const err = error as Error & { status?: number; type?: string };
      logger.error(requestId, `Catch Error [model=${failedModelId ?? '-'} status=${err.status ?? '-'} type=${err.type ?? '-'}: ${err.message}`);
      recordRequestTiming(path, Date.now() - requestStartTime);
      recordModelTiming(failedModelId, Date.now() - requestStartTime);
      return createEndpointErrorResponse(error as Error, path, requestId);
    }
    })();
    } finally {
      // Both owners are returned here on every terminal path — success, error,
      // and each early return inside the handler (repo rule #8: a leaked
      // reservation is budget nothing can reclaim, and a leaked blob lease pins
      // a payload against every sweep).
      //
      // The extraction's leases are released from its own list, not by walking
      // the body: a ref a client forged into a field of its own must not make
      // this teardown throw on a hash the request never leased.
      if (inlineExtraction) releaseExtractedBlobs(inlineExtraction);
      // §5.9: the reservation covers what this request materialized — the raw
      // receive copy, the decoded text, the parsed object, the serialization
      // copies — so it is returned here, the one point where all of them are
      // unreachable, and before the response body streams to the client
      // (server.ts consumes that stream after this handler returns), which is
      // §5.9's "no admission held during network/SSE streaming".
      //
      // A body whose binary became refs was already released at the send
      // boundary (§5.9's "binary reduced to refs: release after extraction"), so
      // for those requests this is the idempotent backstop, not the release
      // itself; the only thing such a request still materializes after that
      // release is the `sdk://` branches' expansion, which the boundary notes.
      materializationLease?.release();
      // The raw body is read before the response is produced, so this is the one
      // place that returns the spill reservation.
      await rawIngressSpool?.release();
    }

    if (trajectoryRequest) {
      finalResponse = recordTrajectoryResponse(finalResponse, trajectoryRequest, logger);
    }
    // Prevent reverse proxies (Nginx / APISIX / OpenResty) from buffering SSE
    // streams when a converter or upstream omits `X-Accel-Buffering`. Preserves
    // any explicit value already set by an upstream or `response_egress` hook.
    const finalContentType = finalResponse.headers.get('content-type') || '';
    if (finalContentType.includes('text/event-stream') && !finalResponse.headers.has('x-accel-buffering')) {
      const headers = new Headers(finalResponse.headers);
      headers.set('X-Accel-Buffering', 'no');
      finalResponse = new Response(finalResponse.body, {
        status: finalResponse.status,
        statusText: finalResponse.statusText,
        headers,
      });
    }
    // Defer the in-flight decrement until the response body has finished
    // streaming to the client. server.ts consumes this release when it's done
    // piping the body (or immediately for non-streaming/error responses). If the
    // request was never counted (preflight returns before increment) this is a
    // no-op. The release is once-guarded so a redundant call here as a safety net
    // can't double-decrement.
    if (releaseActiveRequest) {
      attachActiveRequestRelease(finalResponse, releaseActiveRequest);
    }
    // §5.7: the Node adapter owns the response pipeline, but not the request id
    // or a logger. Hand it the one call it needs to report a body that fails
    // after the headers have gone out; an ordinary client hang-up stays silent.
    attachStreamFailureReporter(finalResponse, logger, requestId, path);
    return finalResponse;
  },
};
