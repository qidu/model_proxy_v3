/**
 * Agent-signal parsing and composite-candidate pre-ordering.
 * Implements docs/plan-agent-signal-composite-routing.md: parses
 * `x-claude-code-*` gateway hint headers, Codex/pi client identity, and
 * TokenCake-style body metadata (`vllm_xargs.tokencake`) into AgentSignals,
 * keeps an EWMA outcome history per (client, agent, model) plus a per-tool-kind
 * duration table, and reorders composite candidates with a deterministic rule
 * table. Every stage fails open to the incoming candidate order.
 */

import type { CompositeRouteCandidate, CompositeTargetConfig } from './config-loader.js';
import type { Logger } from './logger.js';

export type ClientFamily = 'claude-code' | 'codex' | 'pi' | 'unknown';

export type AgentRequestClass = 'main' | 'subagent' | 'workflow' | 'compaction' | 'auxiliary';

export interface AgentSignals {
  client: ClientFamily;
  requestClass?: AgentRequestClass;
  agentType?: string;                    // Explore | Plan | custom | ...
  isCompaction: boolean;
  contextCompacted: boolean;
  prevToolDurations: Array<{ name: string; ms: number }>;  // ≤32 entries
  promptId?: string;
  // Derived in-proxy (Codex / pi): conversation key + tool-result detection
  conversationKey?: string;              // previous_response_id chain / prompt_cache_key
  turnDepth?: number;
  carriesToolResults: boolean;
  predictedStallS?: number;              // client hint (TokenCake stall estimate)
  // TokenCake body metadata (vllm_xargs.tokencake), all optional:
  agentName?: string;
  depth?: number;
  remainingDepth?: number;
  criticalPath?: boolean;
  nearCompletion?: boolean;
  fanoutWidth?: number;
}

const REQUEST_CLASSES: ReadonlySet<string> = new Set(['main', 'subagent', 'workflow', 'compaction', 'auxiliary']);
const MAX_TOOL_DURATION_ENTRIES = 32;
const MAX_TOOL_DURATION_HEADER_CHARS = 4096;
/** Table key for stalls the proxy derived itself (Codex/pi), where the tool name is unknown. */
export const DERIVED_TOOL_KIND = '_derived';
/** Aggregate kind holding the EWMA across every tool kind of one client family. */
const AGGREGATE_TOOL_KIND = '*';

const counters = {
  headersParsed: 0,
  headersSkipped: 0,
};

export function getAgentSignalParseCounters(): { headersParsed: number; headersSkipped: number } {
  return { ...counters };
}

function detectClientFamily(request: Request): ClientFamily {
  if (request.headers.get('x-claude-code-request-class') !== null) return 'claude-code';
  const originator = request.headers.get('originator') ?? '';
  if (originator.toLowerCase().startsWith('codex')) return 'codex';
  const ua = (request.headers.get('user-agent') ?? '').toLowerCase();
  if (ua.startsWith('codex_cli_rs')) return 'codex';
  if (ua.includes('pi-ai') || ua.startsWith('pi/')) return 'pi';
  return 'unknown';
}

/**
 * Parse `x-claude-code-prev-tool-durations`: percent-encoded `<name>=<ms>;...`
 * (spec: docs/api/llm-gateway-protocol-for-claude-code.md, cap 32 entries / 4 KB).
 * Malformed entries are skipped and counted, never fatal.
 */
export function parsePrevToolDurations(raw: string): Array<{ name: string; ms: number }> {
  const clipped = raw.length > MAX_TOOL_DURATION_HEADER_CHARS ? raw.slice(0, MAX_TOOL_DURATION_HEADER_CHARS) : raw;
  const out: Array<{ name: string; ms: number }> = [];
  for (const entry of clipped.split(';')) {
    if (out.length >= MAX_TOOL_DURATION_ENTRIES) break;
    if (!entry) continue;
    const eq = entry.lastIndexOf('=');
    if (eq <= 0) { counters.headersSkipped++; continue; }
    const rawName = entry.slice(0, eq);
    const rawMs = entry.slice(eq + 1);
    if (!/^\d+$/.test(rawMs)) { counters.headersSkipped++; continue; }
    let name: string;
    try {
      name = decodeURIComponent(rawName);
    } catch {
      counters.headersSkipped++;
      continue;
    }
    out.push({ name, ms: Number(rawMs) });
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseTokenCakeMetadata(body: Record<string, unknown>): Partial<AgentSignals> {
  const tokencake = asRecord(asRecord(body.vllm_xargs)?.tokencake);
  if (!tokencake) return {};
  const out: Partial<AgentSignals> = {};
  if (typeof tokencake.agent_name === 'string') out.agentName = tokencake.agent_name;
  if (typeof tokencake.agent_type === 'string') out.agentType = out.agentType ?? tokencake.agent_type;
  const depth = optionalNumber(tokencake.depth);
  if (depth !== undefined) out.depth = depth;
  const remainingDepth = optionalNumber(tokencake.remaining_depth);
  if (remainingDepth !== undefined) out.remainingDepth = remainingDepth;
  if (typeof tokencake.critical_path === 'boolean') out.criticalPath = tokencake.critical_path;
  if (typeof tokencake.near_completion === 'boolean') out.nearCompletion = tokencake.near_completion;
  const fanoutWidth = optionalNumber(tokencake.fanout_width);
  if (fanoutWidth !== undefined) out.fanoutWidth = fanoutWidth;
  const stallEstimate = optionalNumber(asRecord(tokencake.stall_started)?.estimated_duration_s);
  if (stallEstimate !== undefined) out.predictedStallS = stallEstimate;
  return out;
}

/** True when the request body carries tool results (Codex function_call_output, OpenAI role=tool, Anthropic tool_result). */
function carriesToolResults(body: Record<string, unknown>): boolean {
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      const rec = asRecord(item);
      if (rec && (rec.type === 'function_call_output' || rec.type === 'local_shell_call_output')) return true;
    }
  }
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      const rec = asRecord(msg);
      if (!rec) continue;
      if (rec.role === 'tool') return true;
      if (Array.isArray(rec.content)) {
        for (const block of rec.content) {
          const b = asRecord(block);
          if (b && b.type === 'tool_result') return true;
        }
      }
    }
  }
  return false;
}

export interface ParseAgentSignalsOptions {
  requestId?: string;
  logger?: Logger;
}

export function parseAgentSignals(request: Request, body: unknown, opts?: ParseAgentSignalsOptions): AgentSignals {
  const skippedBefore = counters.headersSkipped;
  const signals: AgentSignals = {
    client: detectClientFamily(request),
    isCompaction: request.headers.get('x-claude-code-compaction') !== null,
    contextCompacted: request.headers.get('x-claude-code-context-compacted') !== null,
    prevToolDurations: [],
    carriesToolResults: false,
  };

  const requestClass = request.headers.get('x-claude-code-request-class');
  if (requestClass !== null) {
    counters.headersParsed++;
    const normalized = requestClass.trim().toLowerCase();
    if (REQUEST_CLASSES.has(normalized)) {
      signals.requestClass = normalized as AgentRequestClass;
    } else {
      counters.headersSkipped++;
    }
  }
  const agentType = request.headers.get('x-claude-code-agent-type');
  if (agentType) signals.agentType = agentType;
  const promptId = request.headers.get('x-claude-code-prompt-id');
  if (promptId) signals.promptId = promptId;
  const durations = request.headers.get('x-claude-code-prev-tool-durations');
  if (durations !== null) {
    counters.headersParsed++;
    signals.prevToolDurations = parsePrevToolDurations(durations);
  }

  const record = asRecord(body);
  if (record) {
    Object.assign(signals, parseTokenCakeMetadata(record));
    if (typeof record.previous_response_id === 'string' && record.previous_response_id) {
      signals.conversationKey = record.previous_response_id;
    } else if (typeof record.prompt_cache_key === 'string' && record.prompt_cache_key) {
      signals.conversationKey = record.prompt_cache_key;
    }
    signals.carriesToolResults = carriesToolResults(record);
  }

  const skipped = counters.headersSkipped - skippedBefore;
  if (skipped > 0 && opts?.logger && opts.requestId) {
    opts.logger.warn(opts.requestId, `[agent-routing] skipped ${skipped} malformed x-claude-code-* header entr${skipped === 1 ? 'y' : 'ies'}`);
  }
  return signals;
}

// ---------------------------------------------------------------------------
// Outcome history (§3): EWMA per (client, agent, model) + per-(client, toolKind)
// duration table. In-memory only; cold start means neutral ordering.
// ---------------------------------------------------------------------------

// No `ttftMs`: no rule consumes time-to-first-token, and the attempt loop only sees
// response headers (not first token). Add it back together with a rule that needs it.
export interface AgentModelSample { totalMs: number; tokensOut: number; ok: boolean; }

interface EwmaEntry { value: number; samples: number; }

const KEY_SEP = '\u0001';

export class AgentModelHistory {
  private readonly latency = new Map<string, EwmaEntry>();    // client|agent|model -> totalMs EWMA (ok samples only)
  private readonly throughput = new Map<string, EwmaEntry>(); // client|agent|model -> tokens/ms EWMA
  private readonly failures = new Map<string, number>();      // client|agent|model -> failed sample count
  private readonly toolDurations = new Map<string, EwmaEntry>(); // client|toolKind -> ms EWMA
  private readonly responseEnds = new Map<string, number>();  // conversationKey -> response-end timestamp ms
  private readonly rotations = new Map<string, number>();
  evictions = 0;

  constructor(
    private readonly alpha = 0.5,
    private readonly maxKeys = 4096,
  ) {}

  private cappedSet<T>(map: Map<string, T>, key: string, value: T): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > this.maxKeys) {
      map.delete(map.keys().next().value!);
      this.evictions++;
    }
  }

  private ewmaUpdate(map: Map<string, EwmaEntry>, key: string, value: number): void {
    const prev = map.get(key);
    const next: EwmaEntry = prev
      ? { value: this.alpha * value + (1 - this.alpha) * prev.value, samples: prev.samples + 1 }
      : { value, samples: 1 };
    this.cappedSet(map, key, next);
  }

  private modelKey(client: string, agent: string, model: string): string {
    return `${client}${KEY_SEP}${agent}${KEY_SEP}${model}`;
  }

  recordSample(client: string, agent: string, model: string, sample: AgentModelSample): void {
    const key = this.modelKey(client, agent, model);
    if (!sample.ok) {
      this.cappedSet(this.failures, key, (this.failures.get(key) ?? 0) + 1);
      return;
    }
    if (Number.isFinite(sample.totalMs) && sample.totalMs >= 0) {
      this.ewmaUpdate(this.latency, key, sample.totalMs);
    }
    if (sample.tokensOut > 0 && sample.totalMs > 0) {
      this.ewmaUpdate(this.throughput, key, sample.tokensOut / sample.totalMs);
    }
  }

  latencyMs(client: string, agent: string, model: string): number | undefined {
    return this.latency.get(this.modelKey(client, agent, model))?.value;
  }

  throughputTokensPerMs(client: string, agent: string, model: string): number | undefined {
    return this.throughput.get(this.modelKey(client, agent, model))?.value;
  }

  recordToolDuration(client: string, toolKind: string, ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.ewmaUpdate(this.toolDurations, `${client}${KEY_SEP}${toolKind}`, ms);
    if (toolKind !== AGGREGATE_TOOL_KIND) {
      this.ewmaUpdate(this.toolDurations, `${client}${KEY_SEP}${AGGREGATE_TOOL_KIND}`, ms);
    }
  }

  /** Predicted tool-stall in seconds: max over the given kinds, falling back to the per-client aggregate. */
  predictToolStallS(client: string, toolKinds?: string[]): number | undefined {
    let best: number | undefined;
    if (toolKinds) {
      for (const kind of toolKinds) {
        const v = this.toolDurations.get(`${client}${KEY_SEP}${kind}`)?.value;
        if (v !== undefined && (best === undefined || v > best)) best = v;
      }
    }
    if (best === undefined) {
      best = this.toolDurations.get(`${client}${KEY_SEP}${AGGREGATE_TOOL_KIND}`)?.value;
    }
    return best === undefined ? undefined : best / 1000;
  }

  /** Record when a response for a chained conversation finished (start of a potential tool stall). */
  noteResponseEnd(conversationKey: string, nowMs: number): void {
    this.cappedSet(this.responseEnds, conversationKey, nowMs);
  }

  /** Diff a chained request's arrival against the recorded response end; consumes the entry. */
  deriveStallMs(conversationKey: string, nowMs: number): number | undefined {
    const start = this.responseEnds.get(conversationKey);
    if (start === undefined) return undefined;
    this.responseEnds.delete(conversationKey);
    const stall = nowMs - start;
    return stall >= 0 ? stall : undefined;
  }

  nextRotation(key: string, n: number): number {
    const current = this.rotations.get(key) ?? 0;
    this.cappedSet(this.rotations, key, current + 1);
    return n > 0 ? current % n : 0;
  }

  snapshot(): {
    latencies: Array<{ key: string; totalMs: number; samples: number }>;
    toolDurations: Array<{ key: string; ms: number; samples: number }>;
    failures: Array<{ key: string; count: number }>;
    evictions: number;
  } {
    return {
      latencies: [...this.latency].map(([key, e]) => ({ key, totalMs: e.value, samples: e.samples })),
      toolDurations: [...this.toolDurations].map(([key, e]) => ({ key, ms: e.value, samples: e.samples })),
      failures: [...this.failures].map(([key, count]) => ({ key, count })),
      evictions: this.evictions,
    };
  }
}

let sharedHistory: AgentModelHistory | undefined;

export function getAgentModelHistory(): AgentModelHistory {
  if (!sharedHistory) sharedHistory = new AgentModelHistory();
  return sharedHistory;
}

export function resetAgentModelHistoryForTest(): void {
  sharedHistory = undefined;
  ruleHits.clear();
  counters.headersParsed = 0;
  counters.headersSkipped = 0;
}

export type ResponseBodyEnd = 'complete' | 'cancelled' | 'error';

/**
 * Pass the response body through unchanged and call `onEnd` exactly once when
 * it finishes (so latency and tool-stall start reflect the real end of a
 * stream, not the headers). Bodyless responses end immediately. Stream errors
 * are re-thrown to the consumer after `onEnd('error')`.
 */
export function wrapResponseOnBodyEnd(response: Response, onEnd: (end: ResponseBodyEnd) => void): Response {
  if (!response.body) {
    onEnd('complete');
    return response;
  }
  const reader = response.body.getReader();
  let ended = false;
  const end = (kind: ResponseBodyEnd): void => {
    if (ended) return;
    ended = true;
    onEnd(kind);
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          end('complete');
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        end('error');
        controller.error(err);
      }
    },
    cancel(reason) {
      end('cancelled');
      return reader.cancel(reason);
    },
  });
  return new Response(stream, response);
}

/** Record one composite attempt outcome (success or failure) for a parsed signal context. */
export function recordAgentModelOutcome(
  history: AgentModelHistory,
  signals: AgentSignals,
  model: string,
  ok: boolean,
  totalMs: number,
  tokensOut = 0,
): void {
  history.recordSample(signals.client, agentKeyOf(signals), model, { totalMs, tokensOut, ok });
}

// ---------------------------------------------------------------------------
// Deterministic pre-order (§2): first matching rule re-sorts candidates,
// ties keep the incoming order. The rule table is data, not code.
// ---------------------------------------------------------------------------

const CHEAP_FAST_HINTS = ['cheap', 'fast', 'low-latency', 'low cost', 'small', 'haiku', 'flash', 'mini', 'lite'];

function abilityHas(targetConfig: CompositeTargetConfig, hints: string[]): boolean {
  const ability = targetConfig.ability?.toLowerCase() ?? '';
  return hints.some(hint => ability.includes(hint));
}

export function agentKeyOf(signals: AgentSignals): string {
  return signals.agentType ?? signals.requestClass ?? 'main';
}

/**
 * Blend the client-supplied stall estimate with the per-tool-kind table value
 * (50/50 when both exist), mirroring TokenCake's `_predict`.
 */
export function resolvePredictedStallS(signals: AgentSignals, history: AgentModelHistory): number | undefined {
  const tableEstimate = history.predictToolStallS(signals.client);
  const clientEstimate = signals.predictedStallS;
  if (clientEstimate !== undefined && tableEstimate !== undefined) {
    return (clientEstimate + tableEstimate) / 2;
  }
  return clientEstimate ?? tableEstimate;
}

/** Feed parsed signals into the history: header tool durations and the derived Codex/pi stall sample. */
export function recordAgentSignalSamples(signals: AgentSignals, history: AgentModelHistory, nowMs = Date.now()): void {
  for (const d of signals.prevToolDurations) {
    history.recordToolDuration(signals.client, d.name, d.ms);
  }
  if (signals.conversationKey && signals.carriesToolResults) {
    const stallMs = history.deriveStallMs(signals.conversationKey, nowMs);
    if (stallMs !== undefined) {
      history.recordToolDuration(signals.client, DERIVED_TOOL_KIND, stallMs);
    }
  }
}

function stableSortByRank<T>(items: T[], rank: (item: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index, r: rank(item) }))
    .sort((a, b) => (a.r - b.r) || (a.index - b.index))
    .map(x => x.item);
}

interface ReorderContext {
  signals: AgentSignals;
  history: AgentModelHistory;
  stallThresholdS: number;
}

interface ReorderRule {
  name: string;
  when: (ctx: ReorderContext) => boolean;
  order: (ctx: ReorderContext, candidates: CompositeRouteCandidate[]) => CompositeRouteCandidate[];
}

export const AGENT_ROUTING_RULES: ReorderRule[] = [
  {
    name: 'aux-cheap',
    when: ({ signals }) =>
      signals.requestClass === 'compaction' || signals.requestClass === 'auxiliary' || signals.isCompaction,
    order: (_ctx, candidates) =>
      stableSortByRank(candidates, c => abilityHas(c.targetConfig, CHEAP_FAST_HINTS) ? 0 : 1),
  },
  {
    name: 'critical-fast',
    when: ({ signals }) => signals.criticalPath === true || signals.nearCompletion === true,
    order: (ctx, candidates) => {
      const agent = agentKeyOf(ctx.signals);
      // Unexplored models rank 0: cold start keeps the incoming order, and new
      // models get explored ahead of ones with a known latency.
      return stableSortByRank(candidates, c => ctx.history.latencyMs(ctx.signals.client, agent, c.modelName) ?? 0);
    },
  },
  {
    name: 'stall-throughput',
    when: ctx => {
      const stall = resolvePredictedStallS(ctx.signals, ctx.history);
      return stall !== undefined && stall >= ctx.stallThresholdS;
    },
    order: (ctx, candidates) => {
      const agent = agentKeyOf(ctx.signals);
      return stableSortByRank(candidates, c => {
        const tp = ctx.history.throughputTokensPerMs(ctx.signals.client, agent, c.modelName);
        if (tp !== undefined) return -tp;
        return abilityHas(c.targetConfig, CHEAP_FAST_HINTS) ? -Number.EPSILON : 0;
      });
    },
  },
  {
    name: 'fanout-rotate',
    when: ({ signals }) => (signals.fanoutWidth ?? 0) > 1 && !!signals.promptId,
    order: (ctx, candidates) => {
      const start = ctx.history.nextRotation(`fanout:${ctx.signals.promptId}`, candidates.length);
      return [...candidates.slice(start), ...candidates.slice(0, start)];
    },
  },
];

export interface AgentRoutingReorder {
  candidates: CompositeRouteCandidate[];
  rule: string | null;
}

export function reorderCandidatesForAgentSignals(
  signals: AgentSignals,
  candidates: CompositeRouteCandidate[],
  history: AgentModelHistory,
  opts?: { stallThresholdS?: number },
): AgentRoutingReorder {
  if (candidates.length < 2) return { candidates, rule: null };
  const ctx: ReorderContext = { signals, history, stallThresholdS: opts?.stallThresholdS ?? 2.0 };
  const rule = AGENT_ROUTING_RULES.find(r => r.when(ctx));
  if (!rule) return { candidates, rule: null };
  return { candidates: rule.order(ctx, candidates), rule: rule.name };
}

// ---------------------------------------------------------------------------
// Observability (§6): per-alias rule-hit counts plus the history snapshot.
// ---------------------------------------------------------------------------

const ruleHits = new Map<string, number>(); // `${alias} ${rule}` -> count

export function noteAgentRoutingRuleHit(alias: string, rule: string): void {
  const key = `${alias} ${rule}`;
  ruleHits.set(key, (ruleHits.get(key) ?? 0) + 1);
}

export function getAgentRoutingStats(): {
  headersParsed: number;
  headersSkipped: number;
  ruleHits: Record<string, number>;
  history: ReturnType<AgentModelHistory['snapshot']>;
} {
  return {
    headersParsed: counters.headersParsed,
    headersSkipped: counters.headersSkipped,
    ruleHits: Object.fromEntries([...ruleHits].sort(([a], [b]) => a.localeCompare(b))),
    history: getAgentModelHistory().snapshot(),
  };
}
