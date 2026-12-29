/**
 * Unit tests for the server CLI subcommands (src/cli.ts) and the shared
 * pi-ai model builder (src/utils/pi-model-catalog.ts).
 *
 * Run with:
 *   npx tsx --test tests/unit/cli.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractHeadlessAgentArgs, runCli } from '../../src/cli.js';
import { PROXY_PROVIDER_ID, buildProxyPiModel, parseEndpointSchema, proxyLoopbackBaseUrl } from '../../src/utils/pi-model-catalog.js';
import type { Env } from '../../src/types/shared.js';

const GOOD_CONFIG = `
[general]
global_token_limit = "10B 1w"

[models.claude]
upstream_mode = "anthropic-messages"
base_url = "http://localhost:3000"
fable5 = {target = "claude-fable-5"}
sonnet = {target = "claude-sonnet-5"}

[models.free]
upstream_mode = "openai-completions"
base_url = "http://localhost:3000"
"ds-qn" = {target = "deepseek/deepseek-v4.1-flash", base_url = "https://api.qnaigc.com", api_key = "SECRET_KEY_VALUE"}

[composite]
"smart" = {"fable5" = {share = 10, primary = true}, "sonnet" = {share = 100, fallback = 0}, token_limit = {num = 200000000, duration = "1d"}}

[schedule]
"dddsg" = {"fable5" = [{from = 0, to = 24}]}
`;

// Every target's base_url is empty and unset in the category, plus a
// self-referencing composite target — both are hard errors.
const BAD_CONFIG = `
[models.broken]
base_url = ""
empty = {target = ""}

[composite]
"self" = {"self" = {share = 1}}
`;

// Parses cleanly but configures no models — the export commands must fail loudly.
const NO_MODELS_CONFIG = `
[general]
global_token_limit = "1B 1d"
`;

let tempDir: string;
let goodPath: string;
let badPath: string;
let noModelsPath: string;

before(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'mpv3-cli-test-'));
  goodPath = join(tempDir, 'good.toml');
  badPath = join(tempDir, 'bad.toml');
  noModelsPath = join(tempDir, 'no-models.toml');
  writeFileSync(goodPath, GOOD_CONFIG);
  writeFileSync(badPath, BAD_CONFIG);
  writeFileSync(noModelsPath, NO_MODELS_CONFIG);
});

after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

/** Run runCli with stdout/stderr redirected, returning the captured streams. */
function capture(argv: string[], env: Partial<Env>): { code: number | null; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = ((chunk: unknown) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write;
  // The parser reports config errors through `console.*`, which the unit setup
  // intercepts (tests/setup/silent-logs.ts) before it can reach the stderr
  // write patched above — so capture at the console level too, or the
  // assertions below see an empty stream.
  const origConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const toOut = (...args: unknown[]) => { out.push(`${args.map(String).join(' ')}\n`); };
  const toErr = (...args: unknown[]) => { err.push(`${args.map(String).join(' ')}\n`); };
  console.log = toOut;
  console.info = toOut;
  console.warn = toErr;
  console.error = toErr;
  try {
    return { code: runCli(argv, env as Env), out: out.join(''), err: err.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    console.log = origConsole.log;
    console.info = origConsole.info;
    console.warn = origConsole.warn;
    console.error = origConsole.error;
  }
}

function envFor(configPath: string, extra: Partial<Env> = {}): Partial<Env> {
  return { PROXY_CONFIG_PATH: configPath, ...extra };
}

// ---------------------------------------------------------------------------
// Argument parsing / dispatch
// ---------------------------------------------------------------------------

describe('runCli argument handling', () => {
  it('returns null and writes nothing when given no arguments', () => {
    const result = capture([], envFor(goodPath));
    assert.equal(result.code, null, 'no args must mean "start the server"');
    assert.equal(result.out, '');
    assert.equal(result.err, '');
  });

  it('--help exits 0 and documents every command', () => {
    const result = capture(['--help'], envFor(goodPath));
    assert.equal(result.code, 0);
    for (const command of ['--list-models', '--export-pi-models', '--export-openclaw-providers', '--validate-config', '--version', '--default-model', '--model', '--prompt', '--agent-engine', '--endpoint']) {
      assert.ok(result.out.includes(command), `help must mention ${command}`);
    }
    assert.ok(result.out.includes('~/.pi/agent/models.json'), 'help must point --export-pi-models at the pi models file');
    assert.ok(result.out.includes('~/.pi/agent/settings.json'), 'help must point the default* fields at the pi settings file');
    assert.ok(
      result.out.includes('~/.openclaw/openclaw.json'),
      'help must point --export-openclaw-providers at the OpenClaw config file',
    );
  });

  it('--version prints the shared VERSION without loading config', () => {
    const result = capture(
      ['--version'],
      envFor(join(tempDir, 'missing.toml'), { VERSION: 'v2.8.6-8th-g529ff1a' }),
    );
    assert.equal(result.code, 0);
    assert.equal(result.out, 'model-proxy-v3@v2.8.6-8th-g529ff1a\n');
    assert.equal(result.err, '');
  });

  it('rejects an unknown argument with exit code 2', () => {
    const result = capture(['--bogus'], envFor(goodPath));
    assert.equal(result.code, 2);
    assert.match(result.err, /Unknown argument: --bogus/);
  });

  it('rejects more than one command with exit code 2', () => {
    const result = capture(['--validate-config', '--list-models'], envFor(goodPath));
    assert.equal(result.code, 2);
    assert.match(result.err, /Only one command may be given/);
  });

  it('rejects --json without --list-models', () => {
    for (const argv of [
      ['--validate-config', '--json'],
      ['--export-pi-models', '--json'],
      ['--export-openclaw-providers', '--json'],
    ]) {
      const result = capture(argv, envFor(goodPath));
      assert.equal(result.code, 2, `${argv.join(' ')} must be a usage error`);
      assert.match(result.err, /--json is only supported with --list-models/);
    }
  });

  it('rejects a flags-only invocation with exit code 2', () => {
    const result = capture(['--json'], envFor(goodPath));
    assert.equal(result.code, 2);
    assert.match(result.err, /No command given \(only flags were supplied\)/);
  });

  it('rejects --default-model without a value', () => {
    const result = capture(['--export-pi-models', '--default-model'], envFor(goodPath));
    assert.equal(result.code, 2);
    assert.match(result.err, /--default-model requires a model id/);
  });

  it('rejects --default-model without --export-pi-models', () => {
    const result = capture(['--list-models', '--default-model', 'fable5'], envFor(goodPath));
    assert.equal(result.code, 2);
    assert.match(result.err, /--default-model is only supported with --export-pi-models/);
  });

  it('does not mistake the --default-model value for an unknown argument or a command', () => {
    const result = capture(['--export-pi-models', '--default-model', '--validate-config'], envFor(goodPath));
    assert.equal(result.code, 2, 'a flag-shaped value must be rejected, not treated as a command');
    assert.match(result.err, /--default-model requires a model id/);
  });
});

describe('extractHeadlessAgentArgs', () => {
  it('extracts the model and prompt while preserving --agent and other arguments', () => {
    const result = extractHeadlessAgentArgs(['--agent', '--dashboard', '--model', 'smart', '--prompt', 'Explain this repo']);
    assert.deepEqual(result, {
      rest: ['--agent', '--dashboard'],
      options: { model: 'smart', prompt: 'Explain this repo' },
    });
  });

  it('leaves ordinary server arguments untouched', () => {
    assert.deepEqual(extractHeadlessAgentArgs(['--agent']), { rest: ['--agent'] });
  });

  it('rejects missing, empty, or flag-shaped values', () => {
    assert.match(extractHeadlessAgentArgs(['--model']).error!, /requires a non-empty string value/);
    assert.match(extractHeadlessAgentArgs(['--prompt', '']).error!, /requires a non-empty string value/);
    assert.match(extractHeadlessAgentArgs(['--model', '--prompt', 'task']).error!, /requires a non-empty string value/);
  });

  it('requires --model when --prompt is given, treats --model alone as a preselected default, and rejects duplicates', () => {
    const modelOnly = extractHeadlessAgentArgs(['--model', 'smart']);
    assert.equal(modelOnly.error, undefined);
    assert.equal(modelOnly.options, undefined);
    assert.equal(modelOnly.defaultModel, 'smart');
    assert.match(extractHeadlessAgentArgs(['--prompt', 'task']).error!, /--prompt requires --model/);
    assert.match(
      extractHeadlessAgentArgs(['--model', 'one', '--model', 'two', '--prompt', 'task']).error!,
      /may only be given once/,
    );
  });

  it('extracts the engine for interactive and headless sessions', () => {
    assert.deepEqual(extractHeadlessAgentArgs(['--agent', '--agent-engine', 'freehand']), {
      rest: ['--agent'],
      engine: 'freehand',
    });
    assert.deepEqual(extractHeadlessAgentArgs([
      '--agent-engine', 'pi', '--model', 'smart', '--prompt', 'task',
    ]), {
      rest: [],
      engine: 'pi',
      options: { model: 'smart', prompt: 'task' },
    });
  });

  it('rejects missing, duplicate, and unknown engine values', () => {
    assert.match(extractHeadlessAgentArgs(['--agent-engine']).error!, /requires a non-empty string value/);
    assert.match(extractHeadlessAgentArgs(['--agent-engine', 'other']).error!, /must be pi or freehand/);
    assert.match(
      extractHeadlessAgentArgs(['--agent-engine', 'pi', '--agent-engine', 'freehand']).error!,
      /may only be given once/,
    );
  });
});

// ---------------------------------------------------------------------------
// --export-pi-models
// ---------------------------------------------------------------------------

describe('--export-pi-models', () => {
  it('emits a single-provider models file with one entry per target model and alias', () => {
    const result = capture(['--export-pi-models'], envFor(goodPath));
    assert.equal(result.code, 0);

    const file = JSON.parse(result.out) as {
      defaultProvider: string;
      defaultModel: string;
      providers: Record<string, { api: string; apiKey: string; baseUrl: string; models: Array<Record<string, unknown>> }>;
    };
    assert.equal(file.defaultProvider, PROXY_PROVIDER_ID);
    assert.equal(file.defaultModel, 'fable5', 'defaultModel defaults to the first configured model');
    assert.deepEqual(Object.keys(file.providers), [PROXY_PROVIDER_ID]);

    const provider = file.providers[PROXY_PROVIDER_ID];
    assert.equal(provider.api, 'anthropic-messages');
    assert.equal(provider.apiKey, 'sk-hi');
    assert.equal(provider.baseUrl, 'http://127.0.0.1:8788');

    // 3 target models (fable5, sonnet, ds-qn) + 1 composite + 1 schedule alias
    assert.deepEqual(provider.models.map((m) => m.id), ['fable5', 'sonnet', 'ds-qn', 'smart', 'dddsg']);
    assert.deepEqual(provider.models[0], {
      id: 'fable5',
      name: 'fable5',
      api: 'anthropic-messages',
      provider: PROXY_PROVIDER_ID,
      baseUrl: 'http://127.0.0.1:8788',
      reasoning: true,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 8_192,
    });
  });

  it('never leaks a configured api_key into the exported provider', () => {
    const result = capture(['--export-pi-models'], envFor(goodPath));
    assert.equal(result.code, 0);
    assert.ok(!result.out.includes('SECRET_KEY_VALUE'), 'target api_key must never be exported');
  });

  it('uses the PORT env for the loopback baseUrl on the provider and every model', () => {
    const result = capture(['--export-pi-models'], envFor(goodPath, { PORT: '9001' }));
    const file = JSON.parse(result.out) as {
      providers: Record<string, { baseUrl: string; models: Array<{ baseUrl: string }> }>;
    };
    const provider = file.providers[PROXY_PROVIDER_ID];
    assert.equal(provider.baseUrl, 'http://127.0.0.1:9001');
    assert.equal(provider.models.length, 5);
    for (const model of provider.models) {
      assert.equal(model.baseUrl, 'http://127.0.0.1:9001');
    }
  });

  it('names the --default-model alias as defaultModel', () => {
    const result = capture(['--export-pi-models', '--default-model', 'smart'], envFor(goodPath));
    assert.equal(result.code, 0);

    const file = JSON.parse(result.out) as { defaultProvider: string; defaultModel: string };
    assert.equal(file.defaultProvider, PROXY_PROVIDER_ID);
    assert.equal(file.defaultModel, 'smart');
  });

  it('rejects a --default-model that is not a configured model or alias', () => {
    const result = capture(['--export-pi-models', '--default-model', 'nope'], envFor(goodPath));
    assert.equal(result.code, 2);
    assert.match(result.err, /--default-model "nope" is not a configured model or alias/);
    assert.match(result.err, /fable5/, 'the error must list ids that would have worked');
  });
});

// ---------------------------------------------------------------------------
// --export-openclaw-providers
// ---------------------------------------------------------------------------

describe('--export-openclaw-providers', () => {
  it('emits one proxy provider keyed by id with a model entry per target model and alias', () => {
    const result = capture(['--export-openclaw-providers'], envFor(goodPath));
    assert.equal(result.code, 0);

    const config = JSON.parse(result.out) as {
      models: {
        mode: string;
        providers: Record<
          string,
          { baseUrl: string; apiKey: string; auth: string; api: string; models: Array<Record<string, unknown>> }
        >;
      };
    };
    assert.equal(config.models.mode, 'merge');
    assert.deepEqual(Object.keys(config.models.providers), [PROXY_PROVIDER_ID]);

    const provider = config.models.providers[PROXY_PROVIDER_ID];
    assert.equal(provider.baseUrl, 'http://127.0.0.1:8788');
    assert.equal(provider.apiKey, 'sk-hi');
    assert.equal(provider.auth, 'api-key');
    assert.equal(provider.api, 'anthropic-messages');

    // 3 target models (fable5, sonnet, ds-qn) + 1 composite + 1 schedule alias
    assert.deepEqual(provider.models.map((m) => m.id), ['fable5', 'sonnet', 'ds-qn', 'smart', 'dddsg']);
    assert.deepEqual(provider.models[0], {
      id: 'fable5',
      name: 'fable5',
      reasoning: true,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 8_192,
    });
  });

  it('never leaks a configured api_key into the exported provider', () => {
    const result = capture(['--export-openclaw-providers'], envFor(goodPath));
    assert.equal(result.code, 0);
    assert.ok(!result.out.includes('SECRET_KEY_VALUE'), 'target api_key must never be exported');
  });

  it('uses the PORT env for the provider baseUrl', () => {
    const result = capture(['--export-openclaw-providers'], envFor(goodPath, { PORT: '9001' }));
    const config = JSON.parse(result.out) as {
      models: { providers: Record<string, { baseUrl: string }> };
    };
    assert.equal(config.models.providers[PROXY_PROVIDER_ID].baseUrl, 'http://127.0.0.1:9001');
  });

  it('fails loudly when the config defines no models', () => {
    const result = capture(['--export-openclaw-providers'], envFor(noModelsPath));
    assert.equal(result.code, 1);
    assert.match(result.err, /the config defines no models/);
    assert.equal(result.out, '');
  });
});

// ---------------------------------------------------------------------------
// --list-models
// ---------------------------------------------------------------------------

describe('--list-models', () => {
  it('renders every target model and alias without leaking api_key values', () => {
    const result = capture(['--list-models'], envFor(goodPath));
    assert.equal(result.code, 0);

    for (const id of ['fable5', 'sonnet', 'ds-qn', 'smart', 'dddsg']) {
      assert.ok(result.out.includes(id), `table must list ${id}`);
    }
    assert.ok(result.out.includes('https://api.qnaigc.com'), 'target base_url must be shown');
    assert.ok(!result.out.includes('SECRET_KEY_VALUE'), 'api_key value must never be printed');
  });

  it('--json emits the sanitized dashboard shape with api_key stripped', () => {
    const result = capture(['--list-models', '--json'], envFor(goodPath));

    const payload = JSON.parse(result.out) as {
      models: Record<string, Record<string, unknown>>;
      composite: Record<string, unknown>;
      schedule: Record<string, unknown>;
    };
    assert.deepEqual(payload.models.free['ds-qn'], ['deepseek/deepseek-v4.1-flash', 'https://api.qnaigc.com', '']);
    assert.deepEqual(Object.keys(payload.composite), ['smart']);
    assert.deepEqual(Object.keys(payload.schedule), ['dddsg']);
    assert.ok(!result.out.includes('SECRET_KEY_VALUE'));

    const smart = payload.composite.smart as Record<string, unknown>;
    assert.deepEqual(smart.token_limit, { num: 200000000, duration: '1d' });
    assert.deepEqual(smart.fable5, { share: 10, primary: true });
  });

  it('gives each aliased target its own line instead of one comma-joined cell', () => {
    const result = capture(['--list-models'], envFor(goodPath));
    assert.equal(result.code, 0);

    // No single line carries both composite targets...
    const lines = result.out.split('\n');
    const first = lines.find((line) => line.includes('fable5 (primary, share=10)'));
    assert.ok(first, 'the first composite target must be listed');
    assert.ok(!first.includes('sonnet'), 'each composite target must get its own line');
    assert.ok(!result.out.includes('fable5 (primary, share=10), sonnet'), 'composite targets must not be comma-joined');

    // ...and the same holds for the schedule alias.
    const schedule = lines.find((line) => line.includes('fable5@0-24'));
    assert.ok(schedule, 'the schedule target must be listed');
    assert.ok(!result.out.includes('fable5@0-24, '), 'schedule targets must not be comma-joined');
  });
});

// ---------------------------------------------------------------------------
// --validate-config
// ---------------------------------------------------------------------------

describe('--validate-config', () => {
  it('exits 0 with no output on stderr for a valid config', () => {
    const result = capture(['--validate-config'], envFor(goodPath));
    assert.equal(result.code, 0);
    assert.equal(result.err, '', 'a valid config must not log parser errors');
    assert.match(result.out, /0 errors, 0 warnings — config is valid/);
    assert.match(result.out, /3 target models, 1 composite aliases, 1 schedule aliases/);
  });

  it('exits 1 and reports each error for an invalid config', () => {
    const result = capture(['--validate-config'], envFor(badPath));
    assert.equal(result.code, 1);
    assert.match(result.out, /config is INVALID/);
    // Errors are emitted by the parser itself (stderr), not re-printed as a list.
    assert.match(result.err, /models\.broken\.empty: target cannot be empty/);
    assert.match(result.err, /composite\.self\.self: composite alias "self" cannot list itself as a target/);
  });

  it('exits 1 when the config file is missing', () => {
    const missing = join(tempDir, 'does-not-exist.toml');
    for (const command of ['--validate-config', '--list-models', '--export-pi-models']) {
      const result = capture([command], envFor(missing));
      assert.equal(result.code, 1, `${command} must fail on a missing config`);
      assert.match(result.err, /Failed to load config|Cannot read config file/);
    }
  });
});

// ---------------------------------------------------------------------------
// pi-model-catalog
// ---------------------------------------------------------------------------

describe('proxyLoopbackBaseUrl', () => {
  it('defaults to 8788 for undefined, empty, and non-numeric ports', () => {
    for (const port of [undefined, '', 'abc', '0', '-1']) {
      assert.equal(proxyLoopbackBaseUrl(port), 'http://127.0.0.1:8788');
    }
  });

  it('accepts numeric strings and numbers', () => {
    assert.equal(proxyLoopbackBaseUrl('9001'), 'http://127.0.0.1:9001');
    assert.equal(proxyLoopbackBaseUrl(9001), 'http://127.0.0.1:9001');
  });
});

describe('buildProxyPiModel', () => {
  it('keys every pi Model field off the alias and the given baseUrl', () => {
    const model = buildProxyPiModel('some-alias', 'http://127.0.0.1:1234');
    assert.equal(model.id, 'some-alias');
    assert.equal(model.name, 'some-alias');
    assert.equal(model.baseUrl, 'http://127.0.0.1:1234');
    assert.equal(model.api, 'anthropic-messages');
    assert.equal(model.provider, PROXY_PROVIDER_ID);
  });
});

describe('extractHeadlessAgentArgs with --acp', () => {
  it('allows --acp with optional --model and --agent-engine without --prompt', () => {
    const parsed = extractHeadlessAgentArgs(['--acp', '--model', 'sonnet', '--agent-engine', 'freehand']);
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.options, undefined);
    assert.equal(parsed.defaultModel, 'sonnet');
    assert.equal(parsed.engine, 'freehand');
    assert.deepEqual(parsed.rest, ['--acp']);
  });

  it('rejects --prompt when combined with --acp', () => {
    const parsed = extractHeadlessAgentArgs(['--acp', '--model', 'sonnet', '--prompt', 'hi']);
    assert.match(parsed.error ?? '', /--prompt cannot be combined with --acp/);
  });

  it('treats --model without --prompt as a preselected default outside --acp', () => {
    const parsed = extractHeadlessAgentArgs(['--model', 'sonnet']);
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.options, undefined);
    assert.equal(parsed.defaultModel, 'sonnet');
    assert.equal(extractHeadlessAgentArgs(['--prompt', 'task']).error, '--prompt requires --model');
  });

  it('parses --endpoint short aliases and canonical API names for --acp, --agent, and headless mode', () => {
    assert.equal(parseEndpointSchema('messages'), 'anthropic-messages');
    assert.equal(parseEndpointSchema('completions'), 'openai-completions');
    assert.equal(parseEndpointSchema('responses'), 'openai-responses');
    assert.equal(parseEndpointSchema('open-responses'), 'open-responses');
    assert.equal(parseEndpointSchema('gemini'), 'google-generative-ai');
    assert.equal(parseEndpointSchema('  OPENAI-RESPONSES '), 'openai-responses');
    assert.equal(parseEndpointSchema('pi-messages'), null);
    assert.equal(parseEndpointSchema('unknown'), null);

    const acpParsed = extractHeadlessAgentArgs(['--acp', '--model', 'sonnet', '--endpoint', 'responses']);
    assert.equal(acpParsed.error, undefined);
    assert.equal(acpParsed.defaultModel, 'sonnet');
    assert.equal(acpParsed.endpoint, 'openai-responses');
    assert.deepEqual(acpParsed.rest, ['--acp']);

    const agentParsed = extractHeadlessAgentArgs(['--agent', '--endpoint', 'completions']);
    assert.equal(agentParsed.error, undefined);
    assert.equal(agentParsed.endpoint, 'openai-completions');
    assert.deepEqual(agentParsed.rest, ['--agent']);

    const headlessParsed = extractHeadlessAgentArgs(['--model', 'sonnet', '--prompt', 'hi', '--endpoint', 'gemini']);
    assert.equal(headlessParsed.error, undefined);
    assert.deepEqual(headlessParsed.options, { model: 'sonnet', prompt: 'hi' });
    assert.equal(headlessParsed.endpoint, 'google-generative-ai');

    const freehandOk = extractHeadlessAgentArgs(['--acp', '--agent-engine', 'freehand', '--endpoint', 'completions']);
    assert.equal(freehandOk.error, undefined);
    assert.equal(freehandOk.endpoint, 'openai-completions');
  });

  it('rejects invalid, duplicate, or FreeHand-incompatible --endpoint values', () => {
    const unknown = extractHeadlessAgentArgs(['--acp', '--endpoint', 'bogus']);
    assert.match(unknown.error ?? '', /--endpoint must be one of:/);

    const missing = extractHeadlessAgentArgs(['--agent', '--endpoint']);
    assert.match(missing.error ?? '', /--endpoint requires a non-empty string value/);

    const duplicate = extractHeadlessAgentArgs(['--acp', '--endpoint', 'messages', '--endpoint', 'responses']);
    assert.match(duplicate.error ?? '', /--endpoint may only be given once/);

    const freehandMismatch = extractHeadlessAgentArgs(['--acp', '--agent-engine', 'freehand', '--endpoint', 'responses']);
    assert.match(freehandMismatch.error ?? '', /FreeHand only supports openai-completions/);
  });
});
