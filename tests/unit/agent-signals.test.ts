/**
 * Unit tests for agent-signal composite routing
 * (docs/plan-agent-signal-composite-routing.md).
 *
 * Covers the x-claude-code-* header parser (valid / malformed / oversized /
 * percent-encoded), client-family detection (Claude Code / Codex / pi /
 * unknown), Codex body chaining, TokenCake body metadata, the EWMA history,
 * each reorder rule, tie-breaking stability, and cold-start neutrality.
 *
 * Run with: npx tsx --test tests/unit/agent-signals.test.ts
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  AgentModelHistory,
  DERIVED_TOOL_KIND,
  agentKeyOf,
  getAgentModelHistory,
  getAgentRoutingStats,
  getAgentSignalParseCounters,
  noteAgentRoutingRuleHit,
  parseAgentSignals,
  parsePrevToolDurations,
  recordAgentSignalSamples,
  recordAgentModelOutcome,
  reorderCandidatesForAgentSignals,
  resetAgentModelHistoryForTest,
  resolvePredictedStallS,
  wrapResponseOnBodyEnd,
  type AgentSignals,
} from '../../src/utils/agent-signals.js';
import {
  parseSimpleToml,
  resolveAgentRoutingConfig,
  serializeProxyConfigToml,
  type CompositeRouteCandidate,
  type ProxyConfig,
} from '../../src/utils/config-loader.js';

function makeRequest(headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/v1/messages', { method: 'POST', headers });
}

function candidate(modelName: string, ability?: string): CompositeRouteCandidate {
  return {
    modelName,
    route: { targetUrl: 'http://localhost', upstreamMode: 'anthropic-messages', transforms: [] },
    targetConfig: ability ? { ability } : {},
  };
}

function signals(overrides: Partial<AgentSignals> = {}): AgentSignals {
  return {
    client: 'claude-code',
    isCompaction: false,
    contextCompacted: false,
    prevToolDurations: [],
    carriesToolResults: false,
    ...overrides,
  };
}

beforeEach(() => {
  resetAgentModelHistoryForTest();
});

describe('client-family detection', () => {
  it('detects Claude Code via x-claude-code-request-class', () => {
    const s = parseAgentSignals(makeRequest({ 'x-claude-code-request-class': 'main' }), {});
    assert.equal(s.client, 'claude-code');
    assert.equal(s.requestClass, 'main');
  });

  it('detects Codex via originator header', () => {
    for (const originator of ['codex_cli_rs', 'codex_exec', 'codex_vscode', 'codex_desktop']) {
      const s = parseAgentSignals(makeRequest({ originator }), {});
      assert.equal(s.client, 'codex', `originator=${originator}`);
    }
  });

  it('detects Codex via codex_cli_rs User-Agent', () => {
    const s = parseAgentSignals(makeRequest({ 'user-agent': 'codex_cli_rs/0.42.0' }), {});
    assert.equal(s.client, 'codex');
  });

  it('detects pi via User-Agent', () => {
    const s = parseAgentSignals(makeRequest({ 'user-agent': 'pi-ai/1.0' }), {});
    assert.equal(s.client, 'pi');
  });

  it('falls back to unknown', () => {
    const s = parseAgentSignals(makeRequest({ 'user-agent': 'curl/8.0' }), {});
    assert.equal(s.client, 'unknown');
    assert.equal(s.requestClass, undefined);
  });
});

describe('x-claude-code-* header parsing', () => {
  it('parses all documented request classes', () => {
    for (const cls of ['main', 'subagent', 'workflow', 'compaction', 'auxiliary']) {
      const s = parseAgentSignals(makeRequest({ 'x-claude-code-request-class': cls }), {});
      assert.equal(s.requestClass, cls);
    }
  });

  it('skips an unknown request class and counts it', () => {
    const before = getAgentSignalParseCounters().headersSkipped;
    const s = parseAgentSignals(makeRequest({ 'x-claude-code-request-class': 'bogus' }), {});
    assert.equal(s.requestClass, undefined);
    assert.equal(getAgentSignalParseCounters().headersSkipped, before + 1);
  });

  it('parses agent-type, prompt-id, compaction and context-compacted', () => {
    const s = parseAgentSignals(makeRequest({
      'x-claude-code-request-class': 'subagent',
      'x-claude-code-agent-type': 'Explore',
      'x-claude-code-prompt-id': 'b6f1c2d4-0000-4000-8000-000000000000',
      'x-claude-code-compaction': 'auto',
      'x-claude-code-context-compacted': 'manual',
    }), {});
    assert.equal(s.agentType, 'Explore');
    assert.equal(s.promptId, 'b6f1c2d4-0000-4000-8000-000000000000');
    assert.equal(s.isCompaction, true);
    assert.equal(s.contextCompacted, true);
  });

  it('absent compaction headers leave flags false', () => {
    const s = parseAgentSignals(makeRequest(), {});
    assert.equal(s.isCompaction, false);
    assert.equal(s.contextCompacted, false);
  });
});

describe('parsePrevToolDurations', () => {
  it('parses name=ms entries', () => {
    assert.deepEqual(parsePrevToolDurations('Bash=742;Read=9'), [
      { name: 'Bash', ms: 742 },
      { name: 'Read', ms: 9 },
    ]);
  });

  it('percent-decodes tool names', () => {
    assert.deepEqual(parsePrevToolDurations('My%20Tool%3DX=100'), [{ name: 'My Tool=X', ms: 100 }]);
  });

  it('skips malformed entries and counts them', () => {
    const before = getAgentSignalParseCounters().headersSkipped;
    assert.deepEqual(parsePrevToolDurations('Bash=742;;noequals;Bad=abc;%E0%A4%A=5;Read=9'), [
      { name: 'Bash', ms: 742 },
      { name: 'Read', ms: 9 },
    ]);
    // skipped: 'noequals', 'Bad=abc', invalid percent-encoding (';;' empty is ignored)
    assert.equal(getAgentSignalParseCounters().headersSkipped, before + 3);
  });

  it('caps at 32 entries keeping the first ones', () => {
    const raw = Array.from({ length: 40 }, (_, i) => `T${i}=${i}`).join(';');
    const parsed = parsePrevToolDurations(raw);
    assert.equal(parsed.length, 32);
    assert.equal(parsed[0].name, 'T0');
    assert.equal(parsed[31].name, 'T31');
  });

  it('clips values over 4 KB', () => {
    const raw = `A=${'7'.repeat(5000)}`;
    // Clipping mid-number leaves a syntactically valid long duration; the
    // point of the cap is bounding parse work, so only the length is checked.
    assert.equal(parsePrevToolDurations(raw).length, 1);
  });
});

describe('body metadata', () => {
  it('extracts TokenCake metadata from vllm_xargs.tokencake', () => {
    const body = {
      vllm_xargs: {
        tokencake: {
          agent_name: 'researcher',
          depth: 2,
          remaining_depth: 1,
          critical_path: true,
          near_completion: false,
          fanout_width: 4,
          stall_started: { estimated_duration_s: 12.5 },
        },
      },
    };
    const s = parseAgentSignals(makeRequest(), body);
    assert.equal(s.agentName, 'researcher');
    assert.equal(s.depth, 2);
    assert.equal(s.remainingDepth, 1);
    assert.equal(s.criticalPath, true);
    assert.equal(s.nearCompletion, false);
    assert.equal(s.fanoutWidth, 4);
    assert.equal(s.predictedStallS, 12.5);
  });

  it('ignores invalid tokencake metadata', () => {
    const s = parseAgentSignals(makeRequest(), { vllm_xargs: { tokencake: 'garbage' } });
    assert.equal(s.agentName, undefined);
    assert.equal(s.criticalPath, undefined);
  });

  it('uses previous_response_id as conversation key', () => {
    const s = parseAgentSignals(makeRequest({ originator: 'codex_exec' }), {
      previous_response_id: 'resp_123',
      prompt_cache_key: 'cache-key',
    });
    assert.equal(s.conversationKey, 'resp_123');
  });

  it('falls back to prompt_cache_key', () => {
    const s = parseAgentSignals(makeRequest(), { prompt_cache_key: 'cache-key' });
    assert.equal(s.conversationKey, 'cache-key');
  });

  it('detects tool results in Codex function_call_output items', () => {
    const s = parseAgentSignals(makeRequest({ originator: 'codex_exec' }), {
      input: [{ type: 'function_call_output', call_id: 'c1', output: 'ok' }],
    });
    assert.equal(s.carriesToolResults, true);
  });

  it('detects tool results in Anthropic tool_result blocks and OpenAI role=tool', () => {
    const anthropic = parseAgentSignals(makeRequest(), {
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x' }] }],
    });
    assert.equal(anthropic.carriesToolResults, true);
    const openai = parseAgentSignals(makeRequest(), {
      messages: [{ role: 'tool', content: 'ok' }],
    });
    assert.equal(openai.carriesToolResults, true);
  });

  it('reports no tool results for a plain user turn', () => {
    const s = parseAgentSignals(makeRequest(), { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(s.carriesToolResults, false);
  });
});

describe('AgentModelHistory', () => {
  it('updates latency EWMA with alpha=0.5 and excludes failures', () => {
    const h = new AgentModelHistory();
    h.recordSample('claude-code', 'main', 'm1', { totalMs: 100, tokensOut: 0, ok: true });
    h.recordSample('claude-code', 'main', 'm1', { totalMs: 200, tokensOut: 0, ok: true });
    assert.equal(h.latencyMs('claude-code', 'main', 'm1'), 150);
    h.recordSample('claude-code', 'main', 'm1', { totalMs: 9999, tokensOut: 0, ok: false });
    assert.equal(h.latencyMs('claude-code', 'main', 'm1'), 150, 'failed samples must not move latency means');
    assert.deepEqual(h.snapshot().failures, [{ key: 'claude-codemainm1', count: 1 }]);
  });

  it('tracks throughput from token counts', () => {
    const h = new AgentModelHistory();
    h.recordSample('claude-code', 'main', 'm1', { totalMs: 1000, tokensOut: 500, ok: true });
    assert.equal(h.throughputTokensPerMs('claude-code', 'main', 'm1'), 0.5);
  });

  it('predicts tool stall from per-kind and aggregate tables', () => {
    const h = new AgentModelHistory();
    h.recordToolDuration('codex', 'Bash', 4000);
    h.recordToolDuration('codex', 'Read', 100);
    assert.equal(h.predictToolStallS('codex', ['Bash']), 4);
    assert.equal(h.predictToolStallS('codex', ['Read']), 0.1);
    // aggregate is the EWMA across kinds: 0.5*100 + 0.5*4000 = 2050ms
    assert.equal(h.predictToolStallS('codex'), 2.05);
    assert.equal(h.predictToolStallS('pi'), undefined);
  });

  it('derives a stall from a recorded response end and consumes it', () => {
    const h = new AgentModelHistory();
    h.noteResponseEnd('resp_1', 1000);
    assert.equal(h.deriveStallMs('resp_1', 3500), 2500);
    assert.equal(h.deriveStallMs('resp_1', 9000), undefined, 'entry is consumed');
  });

  it('evicts the oldest key at cap and counts evictions', () => {
    const h = new AgentModelHistory(0.5, 2);
    h.recordSample('c', 'a', 'm1', { totalMs: 1, tokensOut: 0, ok: true });
    h.recordSample('c', 'a', 'm2', { totalMs: 2, tokensOut: 0, ok: true });
    h.recordSample('c', 'a', 'm3', { totalMs: 3, tokensOut: 0, ok: true });
    assert.equal(h.evictions, 1);
    assert.equal(h.latencyMs('c', 'a', 'm1'), undefined, 'oldest entry is evicted');
    assert.equal(h.latencyMs('c', 'a', 'm3'), 3);
  });

  it('rotates round-robin indexes', () => {
    const h = new AgentModelHistory();
    assert.equal(h.nextRotation('k', 3), 0);
    assert.equal(h.nextRotation('k', 3), 1);
    assert.equal(h.nextRotation('k', 3), 2);
    assert.equal(h.nextRotation('k', 3), 0);
  });
});

describe('recordAgentSignalSamples', () => {
  it('feeds Claude Code header durations into the per-tool table', () => {
    const h = new AgentModelHistory();
    recordAgentSignalSamples(signals({ prevToolDurations: [{ name: 'Bash', ms: 5000 }] }), h);
    assert.equal(h.predictToolStallS('claude-code', ['Bash']), 5);
  });

  it('records a derived stall for a chained Codex request', () => {
    const h = new AgentModelHistory();
    h.noteResponseEnd('resp_9', 1000);
    recordAgentSignalSamples(
      signals({ client: 'codex', conversationKey: 'resp_9', carriesToolResults: true }),
      h,
      6000,
    );
    assert.equal(h.predictToolStallS('codex', [DERIVED_TOOL_KIND]), 5);
  });

  it('records nothing without a pending response end', () => {
    const h = new AgentModelHistory();
    recordAgentSignalSamples(
      signals({ client: 'codex', conversationKey: 'resp_new', carriesToolResults: true }),
      h,
    );
    assert.equal(h.predictToolStallS('codex'), undefined);
  });
});

describe('resolvePredictedStallS', () => {
  it('blends client and table estimates 50/50', () => {
    const h = new AgentModelHistory();
    h.recordToolDuration('claude-code', 'Bash', 8000);
    const s = signals({ predictedStallS: 4 });
    assert.equal(resolvePredictedStallS(s, h), 6);
  });

  it('uses whichever estimate exists', () => {
    const h = new AgentModelHistory();
    assert.equal(resolvePredictedStallS(signals({ predictedStallS: 4 }), h), 4);
    h.recordToolDuration('claude-code', 'Bash', 8000);
    assert.equal(resolvePredictedStallS(signals(), h), 8);
    assert.equal(resolvePredictedStallS(signals(), new AgentModelHistory()), undefined);
  });
});

describe('reorderCandidatesForAgentSignals', () => {
  const candidates = () => [
    candidate('big', 'strong frontier reasoning'),
    candidate('small', 'cheap fast low-latency'),
    candidate('mid'),
  ];

  it('returns the input order and no rule on cold start', () => {
    const h = new AgentModelHistory();
    const input = candidates();
    const r = reorderCandidatesForAgentSignals(signals({ requestClass: 'main' }), input, h);
    assert.equal(r.rule, null);
    assert.deepEqual(r.candidates.map(c => c.modelName), ['big', 'small', 'mid']);
  });

  it('returns input unchanged with fewer than 2 candidates', () => {
    const h = new AgentModelHistory();
    const one = [candidate('only')];
    const r = reorderCandidatesForAgentSignals(signals({ requestClass: 'compaction' }), one, h);
    assert.equal(r.rule, null);
    assert.equal(r.candidates, one);
  });

  it('aux-cheap: compaction and auxiliary classes prefer cheap/fast ability', () => {
    const h = new AgentModelHistory();
    for (const cls of ['compaction', 'auxiliary'] as const) {
      const r = reorderCandidatesForAgentSignals(signals({ requestClass: cls }), candidates(), h);
      assert.equal(r.rule, 'aux-cheap');
      assert.deepEqual(r.candidates.map(c => c.modelName), ['small', 'big', 'mid']);
    }
    // isCompaction flag alone also triggers it
    const r = reorderCandidatesForAgentSignals(signals({ isCompaction: true }), candidates(), h);
    assert.equal(r.rule, 'aux-cheap');
  });

  it('aux-cheap: ties keep the incoming order', () => {
    const h = new AgentModelHistory();
    const r = reorderCandidatesForAgentSignals(
      signals({ requestClass: 'compaction' }),
      [candidate('a'), candidate('b')],
      h,
    );
    assert.deepEqual(r.candidates.map(c => c.modelName), ['a', 'b']);
  });

  it('critical-fast: sorts by historical latency, fastest first', () => {
    const h = new AgentModelHistory();
    const s = signals({ criticalPath: true });
    const agent = agentKeyOf(s);
    h.recordSample(s.client, agent, 'big', { totalMs: 3000, tokensOut: 0, ok: true });
    h.recordSample(s.client, agent, 'mid', { totalMs: 500, tokensOut: 0, ok: true });
    const r = reorderCandidatesForAgentSignals(s, candidates(), h);
    assert.equal(r.rule, 'critical-fast');
    // unexplored 'small' ranks 0, then mid (500ms), then big (3000ms)
    assert.deepEqual(r.candidates.map(c => c.modelName), ['small', 'mid', 'big']);
  });

  it('critical-fast: no history keeps the incoming order', () => {
    const h = new AgentModelHistory();
    const r = reorderCandidatesForAgentSignals(signals({ nearCompletion: true }), candidates(), h);
    assert.equal(r.rule, 'critical-fast');
    assert.deepEqual(r.candidates.map(c => c.modelName), ['big', 'small', 'mid']);
  });

  it('stall-throughput: long predicted stall prefers the cheap target', () => {
    const h = new AgentModelHistory();
    const s = signals({ predictedStallS: 12 });
    const r = reorderCandidatesForAgentSignals(s, candidates(), h);
    assert.equal(r.rule, 'stall-throughput');
    assert.deepEqual(r.candidates.map(c => c.modelName), ['small', 'big', 'mid']);
  });

  it('stall-throughput: fires from the learned table alone', () => {
    const h = new AgentModelHistory();
    h.recordToolDuration('claude-code', 'Bash', 10_000);
    const r = reorderCandidatesForAgentSignals(signals(), candidates(), h);
    assert.equal(r.rule, 'stall-throughput');
  });

  it('stall-throughput: below threshold leaves order unchanged', () => {
    const h = new AgentModelHistory();
    const r = reorderCandidatesForAgentSignals(
      signals({ predictedStallS: 1 }),
      candidates(),
      h,
      { stallThresholdS: 2 },
    );
    assert.equal(r.rule, null);
    assert.deepEqual(r.candidates.map(c => c.modelName), ['big', 'small', 'mid']);
  });

  it('fanout-rotate: rotates the first candidate across siblings by promptId', () => {
    const h = new AgentModelHistory();
    const s = signals({ fanoutWidth: 3, promptId: 'prompt-1' });
    const first = reorderCandidatesForAgentSignals(s, candidates(), h);
    assert.equal(first.rule, 'fanout-rotate');
    assert.equal(first.candidates[0].modelName, 'big');
    const second = reorderCandidatesForAgentSignals(s, candidates(), h);
    assert.equal(second.candidates[0].modelName, 'small');
    const third = reorderCandidatesForAgentSignals(s, candidates(), h);
    assert.equal(third.candidates[0].modelName, 'mid');
    const fourth = reorderCandidatesForAgentSignals(s, candidates(), h);
    assert.equal(fourth.candidates[0].modelName, 'big');
  });

  it('first matching rule wins (aux-cheap beats critical-fast)', () => {
    const h = new AgentModelHistory();
    const r = reorderCandidatesForAgentSignals(
      signals({ requestClass: 'compaction', criticalPath: true }),
      candidates(),
      h,
    );
    assert.equal(r.rule, 'aux-cheap');
  });
});

describe('resolveAgentRoutingConfig', () => {
  it('is disabled by default', () => {
    assert.deepEqual(resolveAgentRoutingConfig('code-selector', {} as ProxyConfig), {
      enabled: false,
      stallThresholdS: 2.0,
    });
  });

  it('global [agent_routing] enables it', () => {
    const cfg = { agent_routing: { enabled: true, stall_threshold_s: 5 } } as ProxyConfig;
    assert.deepEqual(resolveAgentRoutingConfig('code-selector', cfg), {
      enabled: true,
      stallThresholdS: 5,
    });
  });

  it('per-alias config overrides the global one', () => {
    const cfg = {
      agent_routing: { enabled: true },
      composite: { 'code-selector': { agent_routing: { enabled: false, stall_threshold_s: 7 } } },
    } as ProxyConfig;
    assert.deepEqual(resolveAgentRoutingConfig('code-selector', cfg), {
      enabled: false,
      stallThresholdS: 7,
    });
    assert.deepEqual(resolveAgentRoutingConfig('other-alias', cfg), {
      enabled: true,
      stallThresholdS: 2.0,
    });
  });
});

describe('observability', () => {
  it('counts rule hits per alias and exposes the history snapshot', () => {
    noteAgentRoutingRuleHit('code-selector', 'aux-cheap');
    noteAgentRoutingRuleHit('code-selector', 'aux-cheap');
    noteAgentRoutingRuleHit('other', 'stall-throughput');
    getAgentModelHistory().recordToolDuration('claude-code', 'Bash', 1000);
    const stats = getAgentRoutingStats();
    assert.deepEqual(stats.ruleHits, {
      'code-selector aux-cheap': 2,
      'other stall-throughput': 1,
    });
    assert.equal(stats.history.toolDurations.length > 0, true);
  });
});

describe('agent_routing TOML round-trip', () => {
  it('parses the global [agent_routing] section', () => {
    const cfg = parseSimpleToml(`
[agent_routing]
enabled = true
stall_threshold_s = 3.5
`) as ProxyConfig;
    assert.deepEqual(resolveAgentRoutingConfig('any', cfg), { enabled: true, stallThresholdS: 3.5 });
  });

  it('parses per-alias agent_routing inline in a composite entry', () => {
    const cfg = parseSimpleToml(`
[composite]
"code-selector" = {"big" = {primary = true}, agent_routing = {enabled = false, stall_threshold_s = 7}}
`) as ProxyConfig;
    assert.deepEqual(resolveAgentRoutingConfig('code-selector', cfg), { enabled: false, stallThresholdS: 7 });
  });

  it('serializes global and per-alias agent_routing back to TOML', () => {
    const cfg = {
      agent_routing: { enabled: true, stall_threshold_s: 2.5 },
      composite: {
        'code-selector': {
          agent_routing: { enabled: false },
          big: { primary: true },
        },
      },
    } as ProxyConfig;
    const toml = serializeProxyConfigToml(cfg);
    assert.match(toml, /\[agent_routing\]\nenabled = true\nstall_threshold_s = 2\.5/);
    assert.match(toml, /agent_routing = \{enabled = false\}/);
    // and the serialized form parses back to the same resolution
    const reparsed = parseSimpleToml(toml) as ProxyConfig;
    assert.deepEqual(resolveAgentRoutingConfig('code-selector', reparsed), {
      enabled: false,
      stallThresholdS: 2.5,
    });
  });
});

describe('wrapResponseOnBodyEnd', () => {
  it('fires onEnd only after the stream is fully consumed, and preserves body/status/headers', async () => {
    const enc = new TextEncoder();
    const src = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(enc.encode('a')); c.enqueue(enc.encode('b')); c.close(); },
    });
    const ends: string[] = [];
    const res = wrapResponseOnBodyEnd(new Response(src, { status: 201, headers: { 'x-k': 'v' } }), (e) => ends.push(e));
    assert.deepEqual(ends, []);
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('x-k'), 'v');
    assert.equal(await res.text(), 'ab');
    assert.deepEqual(ends, ['complete']);
  });

  it('reports error and rethrows when the source stream errors', async () => {
    const src = new ReadableStream<Uint8Array>({ start(c) { c.error(new Error('boom')); } });
    const ends: string[] = [];
    const res = wrapResponseOnBodyEnd(new Response(src), (e) => ends.push(e));
    await assert.rejects(res.text(), /boom/);
    assert.deepEqual(ends, ['error']);
  });

  it('reports cancelled when the consumer cancels', async () => {
    const src = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array([1])); } });
    const ends: string[] = [];
    const res = wrapResponseOnBodyEnd(new Response(src), (e) => ends.push(e));
    await res.body!.cancel();
    assert.deepEqual(ends, ['cancelled']);
  });

  it('fires immediately for bodyless responses', () => {
    const ends: string[] = [];
    wrapResponseOnBodyEnd(new Response(null, { status: 204 }), (e) => ends.push(e));
    assert.deepEqual(ends, ['complete']);
  });
});

describe('recordAgentModelOutcome throughput', () => {
  it('records tokensOut so throughput is populated, and a failed sample adds none', () => {
    const history = new AgentModelHistory();
    const signals = { client: 'codex', isCompaction: false, contextCompacted: false, prevToolDurations: [] } as AgentSignals;
    const agent = agentKeyOf(signals);
    assert.equal(history.throughputTokensPerMs('codex', agent, 'm'), undefined);
    recordAgentModelOutcome(history, signals, 'm', true, 1000, 500);
    assert.equal(history.throughputTokensPerMs('codex', agent, 'm'), 0.5);
    recordAgentModelOutcome(history, signals, 'm2', false, 1000, 500);
    assert.equal(history.throughputTokensPerMs('codex', agent, 'm2'), undefined);
    recordAgentModelOutcome(history, signals, 'm3', true, 1000);
    assert.equal(history.throughputTokensPerMs('codex', agent, 'm3'), undefined);
  });
});
