import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  gatherSkillCandidates,
  loadSelectedSkills,
  probeSkillsCli,
  SKILLS_CLI_PROBE_ARGS,
  snapshotWorkDir,
  diffWorkDirSnapshots,
  parseBudget,
  formatBudget,
  formatUsage,
  formatStatusUsage,
  DEFAULT_BUDGET,
  BUDGET_PROMPT_DEFAULT,
  FREEHAND_DEFAULT_BUDGET,
  FREEHAND_BUDGET_PROMPT_DEFAULT,
  BUDGET_REACHED_RESPONSE,
  budgetAcknowledgementAction,
  buildModelPickerItems,
  buildSelfModel,
  RuledInput,
  setProxyLogRow,
  captureConsoleOutput,
  restoreConsoleOutput,
  SPINNER_CHARS,
  agentTitleGlyph,
  agentInputPrompt,
  DiffText,
  looksLikeDiff,
} from '../../src/agent-session.js';
import type { ProxyConfig } from '../../src/utils/config-loader.js';
import { CURSOR_MARKER, Box, Input, Markdown, visibleWidth, type MarkdownTheme } from '@earendil-works/pi-tui';

/**
 * Unit tests for gatherSkillCandidates / loadSelectedSkills: load skills from
 * both the project-scoped dir (workDir/.pi/skills) and a global dir
 * (parameterized here instead of the real ~/.pi/agent/skills), plus skills
 * from a shared lock file (parameterized instead of the real
 * ~/.agents/.skill-lock.json). Tests check real content (which skill names
 * loaded, that formatted output contains the skill body) not just "did not
 * throw".
 */

// gatherSkillCandidates disables pi-scoped skill loading (loadSkills()) on
// win32 (upstream @earendil-works/pi-agent-core bug: relativeEnvPath does
// "/"-string slicing instead of path.relative(), so it hands the `ignore`
// package a raw absolute backslash path and throws — reproduces on any real
// skill directory, not just edge cases). Lock-file-based other-agent
// candidates don't go through loadSkills() and are unaffected. Tests that
// load a real pi-scoped skill assert the win32-disabled behavior instead of
// the real-loading behavior on that platform.
const IS_WIN32 = process.platform === 'win32';

let workDir: string;
let globalSkillsDir: string;
let lockFilePath: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'agent-session-test-workdir-'));
  globalSkillsDir = mkdtempSync(join(tmpdir(), 'agent-session-test-global-'));
  lockFilePath = join(tmpdir(), `agent-session-test-lock-${Date.now()}.json`);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  rmSync(globalSkillsDir, { recursive: true, force: true });
  rmSync(lockFilePath, { force: true });
});

function writeSkill(dir: string, name: string, body: string) {
  const skillDir = join(dir, name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: test skill ${name}\n---\n\n${body}\n`);
}

function writeLockFile(entries: Record<string, { source: string }>) {
  writeFileSync(lockFilePath, JSON.stringify({ skills: entries }, null, 2), 'utf-8');
}

describe('gatherSkillCandidates', () => {
  it('returns empty array when no skills dirs exist and no lock file', async () => {
    const result = await gatherSkillCandidates(
      workDir,
      resolve(globalSkillsDir, 'does-not-exist'),
      join(tmpdir(), 'does-not-exist-lock.json'),
    );
    assert.deepEqual(result, []);
  });

  it('loads a skill from the global dir as a pi-scoped candidate', async () => {
    writeSkill(globalSkillsDir, 'global-skill', 'Do the global thing.');

    const result = await gatherSkillCandidates(workDir, globalSkillsDir, lockFilePath);

    if (IS_WIN32) {
      assert.deepEqual(result, []);
      return;
    }
    assert.equal(result.length, 1);
    assert.equal(result[0].item.value, 'global-skill');
    assert.equal(result[0].item.description, 'pi');
    assert.ok(result[0].skill);
    assert.equal(result[0].skill!.name, 'global-skill');
    assert.match(result[0].skill!.content, /Do the global thing\./);
  });

  it('loads a skill from the project-scoped .pi/skills dir', async () => {
    writeSkill(resolve(workDir, '.pi/skills'), 'project-skill', 'Do the project thing.');

    const result = await gatherSkillCandidates(workDir, resolve(globalSkillsDir, 'does-not-exist'), lockFilePath);

    if (IS_WIN32) {
      assert.deepEqual(result, []);
      return;
    }
    assert.equal(result.length, 1);
    assert.equal(result[0].item.value, 'project-skill');
    assert.equal(result[0].item.description, 'pi');
    assert.ok(result[0].skill);
    assert.equal(result[0].skill!.name, 'project-skill');
    assert.match(result[0].skill!.content, /Do the project thing\./);
  });

  it('loads both project and global skills together', async () => {
    writeSkill(resolve(workDir, '.pi/skills'), 'project-skill', 'Project body.');
    writeSkill(globalSkillsDir, 'global-skill', 'Global body.');

    const result = await gatherSkillCandidates(workDir, globalSkillsDir, lockFilePath);

    if (IS_WIN32) {
      assert.deepEqual(result, []);
      return;
    }
    assert.equal(result.length, 2);
    const names = result.map((c) => c.item.value).sort();
    assert.deepEqual(names, ['global-skill', 'project-skill']);
    for (const c of result) {
      assert.equal(c.item.description, 'pi');
      assert.ok(c.skill);
    }
  });

  it('includes other-agent candidates from the lock file', async () => {
    writeLockFile({
      'other-skill': { source: 'some-org/some-pkg' },
    });

    const result = await gatherSkillCandidates(workDir, resolve(globalSkillsDir, 'does-not-exist'), lockFilePath);

    // Other-agent candidates come from the lock file, not loadSkills(), so
    // they're unaffected by the win32 guard — this holds on every platform.
    assert.equal(result.length, 1);
    assert.equal(result[0].item.value, 'other-skill');
    assert.equal(result[0].item.description, 'needs install — some-org/some-pkg');
    assert.ok(result[0].installSource);
    assert.equal(result[0].installSource, 'some-org/some-pkg');
  });

  it('excludes other-agent skills already installed for pi (dedup)', async () => {
    writeSkill(globalSkillsDir, 'shared-skill', 'Shared body.');
    writeLockFile({
      'shared-skill': { source: 'some-org/some-pkg' },
      'other-skill': { source: 'another-org/another-pkg' },
    });

    const result = await gatherSkillCandidates(workDir, globalSkillsDir, lockFilePath);

    if (IS_WIN32) {
      // shared-skill can't be seen as pi-scoped (loadSkills() is disabled), so
      // it no longer dedupes and both lock-file entries surface as other-agent.
      assert.equal(result.length, 2);
      const names = result.map((c) => c.item.value).sort();
      assert.deepEqual(names, ['other-skill', 'shared-skill']);
      for (const c of result) assert.ok(c.installSource);
      return;
    }
    assert.equal(result.length, 2);
    const names = result.map((c) => c.item.value).sort();
    assert.deepEqual(names, ['other-skill', 'shared-skill']);
    // shared-skill should be pi-scoped (already installed for pi)
    const shared = result.find((c) => c.item.value === 'shared-skill');
    assert.ok(shared?.skill);
    assert.equal(shared!.item.description, 'pi');
    // other-skill should be other-agent
    const other = result.find((c) => c.item.value === 'other-skill');
    assert.ok(other?.installSource);
  });

  it('handles missing/empty lock file gracefully', async () => {
    writeSkill(globalSkillsDir, 'global-skill', 'Global body.');

    // No lock file written (lockFilePath is for a non-existent file)

    const result = await gatherSkillCandidates(workDir, globalSkillsDir, lockFilePath);

    if (IS_WIN32) {
      assert.deepEqual(result, []);
      return;
    }
    assert.equal(result.length, 1);
    assert.equal(result[0].item.value, 'global-skill');
  });

  it('handles malformed lock file gracefully (does not throw)', async () => {
    writeSkill(globalSkillsDir, 'global-skill', 'Global body.');
    writeFileSync(lockFilePath, '{ not valid json', 'utf-8');

    const result = await gatherSkillCandidates(workDir, globalSkillsDir, lockFilePath);

    if (IS_WIN32) {
      assert.deepEqual(result, []);
      return;
    }
    assert.equal(result.length, 1);
    assert.equal(result[0].item.value, 'global-skill');
  });
});

describe('loadSelectedSkills', () => {
  // Note: these tests don't shell out to `skills add` (would need the CLI and
  // a real package source). They only test the pi-scoped path (no install
  // needed) and error handling for missing installed skill after "install".
  // The full install path is exercised in manual integration testing.

  it('returns empty string when no candidates selected', async () => {
    writeSkill(globalSkillsDir, 'skill-a', 'Body A.');

    const candidates = await gatherSkillCandidates(workDir, globalSkillsDir, lockFilePath);
    const result = await loadSelectedSkills(workDir, candidates, new Set());

    assert.equal(result, '');
  });

  it('loads a selected pi-scoped skill and formats it', async () => {
    writeSkill(globalSkillsDir, 'skill-a', 'Body A.');
    writeSkill(globalSkillsDir, 'skill-b', 'Body B.');

    const candidates = await gatherSkillCandidates(workDir, globalSkillsDir, lockFilePath);
    const result = await loadSelectedSkills(workDir, candidates, new Set(['skill-a']));

    if (IS_WIN32) {
      // gatherSkillCandidates() returns [] on win32, so there's no
      // "skill-a" candidate to select — nothing to load or format.
      assert.equal(result, '');
      return;
    }
    assert.match(result, /name="skill-a"/);
    assert.match(result, /Body A\./);
    assert.ok(!result.includes('skill-b'));
  });

  it('loads multiple selected pi-scoped skills joined by double newline', async () => {
    writeSkill(globalSkillsDir, 'skill-a', 'Body A.');
    writeSkill(globalSkillsDir, 'skill-b', 'Body B.');

    const candidates = await gatherSkillCandidates(workDir, globalSkillsDir, lockFilePath);
    const result = await loadSelectedSkills(workDir, candidates, new Set(['skill-a', 'skill-b']));

    if (IS_WIN32) {
      assert.equal(result, '');
      return;
    }
    assert.match(result, /name="skill-a"/);
    assert.match(result, /Body A\./);
    assert.match(result, /name="skill-b"/);
    assert.match(result, /Body B\./);
    assert.ok(result.includes('\n\n')); // join separator
  });

  it('ignores selected names that are not present in the candidate list', async () => {
    const candidates = await gatherSkillCandidates(workDir, globalSkillsDir, lockFilePath);
    const result = await loadSelectedSkills(workDir, candidates, new Set(['not-a-candidate']));
    assert.equal(result, '');
  });
});

/**
 * Unit tests for snapshotWorkDir/diffWorkDirSnapshots: the before/after file
 * snapshot mechanism behind the post-task "files changed" summary. Assertions
 * check actual map contents/classification, not just "did not throw".
 */
describe('snapshotWorkDir', () => {
  it('maps every file under workDir to its mtime', async () => {
    writeFileSync(join(workDir, 'a.txt'), 'a');
    mkdirSync(join(workDir, 'sub'));
    writeFileSync(join(workDir, 'sub', 'b.txt'), 'b');

    const snapshot = await snapshotWorkDir(workDir);

    assert.deepEqual([...snapshot.keys()].sort(), ['a.txt', join('sub', 'b.txt')]);
    for (const mtime of snapshot.values()) {
      assert.equal(typeof mtime, 'number');
      assert.ok(mtime > 0);
    }
  });

  it('skips .git and node_modules subdirectories', async () => {
    writeFileSync(join(workDir, 'kept.txt'), 'kept');
    mkdirSync(join(workDir, '.git'));
    writeFileSync(join(workDir, '.git', 'HEAD'), 'ref: refs/heads/main');
    mkdirSync(join(workDir, 'node_modules'));
    writeFileSync(join(workDir, 'node_modules', 'pkg.js'), 'module.exports = {};');

    const snapshot = await snapshotWorkDir(workDir);

    assert.deepEqual([...snapshot.keys()], ['kept.txt']);
  });

  it('returns an empty map for a directory with no files', async () => {
    const snapshot = await snapshotWorkDir(workDir);
    assert.deepEqual([...snapshot.keys()], []);
  });

  it('returns an empty map when the working directory does not exist', async () => {
    const snapshot = await snapshotWorkDir(join(workDir, 'missing', 'nested'));
    assert.deepEqual([...snapshot.keys()], []);
  });
});

describe('diffWorkDirSnapshots', () => {
  it('classifies a path only in "after" as created', () => {
    const before = new Map<string, number>();
    const after = new Map([['new.txt', 1000]]);

    assert.deepEqual(diffWorkDirSnapshots(before, after), { created: ['new.txt'], modified: [] });
  });

  it('classifies a path with a changed mtime as modified', () => {
    const before = new Map([['changed.txt', 1000]]);
    const after = new Map([['changed.txt', 2000]]);

    assert.deepEqual(diffWorkDirSnapshots(before, after), { created: [], modified: ['changed.txt'] });
  });

  it('excludes a path with an unchanged mtime from both lists', () => {
    const before = new Map([['same.txt', 1000]]);
    const after = new Map([['same.txt', 1000]]);

    assert.deepEqual(diffWorkDirSnapshots(before, after), { created: [], modified: [] });
  });

  it('does not report a path removed in "after" (deletions are not tracked)', () => {
    const before = new Map([['removed.txt', 1000]]);
    const after = new Map<string, number>();

    assert.deepEqual(diffWorkDirSnapshots(before, after), { created: [], modified: [] });
  });

  it('returns created and modified lists sorted for stable output', () => {
    const before = new Map([['z-changed.txt', 1000], ['a-changed.txt', 1000]]);
    const after = new Map([
      ['z-changed.txt', 2000],
      ['a-changed.txt', 2000],
      ['z-new.txt', 1000],
      ['a-new.txt', 1000],
    ]);

    assert.deepEqual(diffWorkDirSnapshots(before, after), {
      created: ['a-new.txt', 'z-new.txt'],
      modified: ['a-changed.txt', 'z-changed.txt'],
    });
  });

  it('reflects a real mtime change on disk via snapshotWorkDir + utimesSync', async () => {
    const filePath = join(workDir, 'real.txt');
    writeFileSync(filePath, 'v1');
    const before = await snapshotWorkDir(workDir);

    const newTime = new Date(Date.now() + 10_000);
    utimesSync(filePath, newTime, newTime);
    const after = await snapshotWorkDir(workDir);

    assert.deepEqual(diffWorkDirSnapshots(before, after), { created: [], modified: ['real.txt'] });
  });
});

/**
 * Unit tests for parseBudget/formatBudget/DEFAULT_BUDGET: the budget-prompt
 * parser (single-kind, explicit input) and the combined default applied when
 * the prompt is left blank (both a token and a turn limit; whichever hits
 * first stops the run — see startAgentSession's turn_end handler).
 */
describe('parseBudget', () => {
  it('parses a bare integer < 1000 as a turn budget', () => {
    assert.deepEqual(parseBudget('20'), { turns: 20 });
    assert.deepEqual(parseBudget('40'), { turns: 40 });
    assert.deepEqual(parseBudget('999'), { turns: 999 });
  });

  it('parses a bare integer >= 1000 as a token budget', () => {
    assert.deepEqual(parseBudget('1000'), { tokens: 1000 });
    assert.deepEqual(parseBudget('2000'), { tokens: 2000 });
  });

  it('parses a fractional bare number as a (rounded) turn count when < 1000', () => {
    assert.deepEqual(parseBudget('1.5'), { turns: 2 });
  });

  it('parses a k-suffixed value as a token budget', () => {
    assert.deepEqual(parseBudget('50k'), { tokens: 50_000 });
    assert.deepEqual(parseBudget('50K'), { tokens: 50_000 });
  });

  it('parses an m-suffixed value as a token budget', () => {
    assert.deepEqual(parseBudget('2m'), { tokens: 2_000_000 });
    assert.deepEqual(parseBudget('2M'), { tokens: 2_000_000 });
  });

  it('parses a b- or t-suffixed value as a token budget', () => {
    assert.deepEqual(parseBudget('1b'), { tokens: 1_000_000_000 });
    assert.deepEqual(parseBudget('1t'), { tokens: 1_000_000_000_000 });
  });

  it('rounds fractional token values', () => {
    assert.deepEqual(parseBudget('1.5k'), { tokens: 1_500 });
  });

  it('parses two whitespace-separated numbers as tokens + turns', () => {
    assert.deepEqual(parseBudget('2m 40'), { tokens: 2_000_000, turns: 40 });
    assert.deepEqual(parseBudget('2000 40'), { tokens: 2000, turns: 40 });
    // bare number < 1000 first also OK (the first slot is always tokens in the
    // two-number form, even if it's a small number — a deliberate "cap tokens
    // low, run a long time" shape).
    assert.deepEqual(parseBudget('20 40'), { tokens: 20, turns: 40 });
  });

  it('rejects zero, negative, and non-numeric input', () => {
    assert.equal(parseBudget('0'), null);
    assert.equal(parseBudget('-5'), null);
    assert.equal(parseBudget('abc'), null);
    assert.equal(parseBudget(''), null);
  });

  it('rejects more than two whitespace-separated tokens', () => {
    assert.equal(parseBudget('1 2 3'), null);
  });

  it('rejects the two-number form when the second slot can\'t be parsed as turns', () => {
    assert.equal(parseBudget('1m abc'), null);
  });
});

describe('DEFAULT_BUDGET', () => {
  it('is a combined 50,000,000-token / 100-turn budget', () => {
    assert.deepEqual(DEFAULT_BUDGET, { tokens: 50_000_000, turns: 100 });
  });

  // The prompt compares the submitted value against BUDGET_PROMPT_DEFAULT to
  // detect "took the default"; if the two drift apart, submitting the prefill
  // silently falls through to parseBudget and loses the turn cap.
  it('keeps BUDGET_PROMPT_DEFAULT in sync with its token count', () => {
    assert.deepEqual(parseBudget(BUDGET_PROMPT_DEFAULT), { tokens: DEFAULT_BUDGET.tokens });
  });

  // Turns is the limit that normally trips first: at a realistic ~30k
  // tokens/turn the 100-turn cap (≈3m tokens) is reached well before the 50m
  // token budget, so a typical run stops on turns. The token budget is the
  // outer bound for runs with unusually large turns. Guards against a turn cap
  // so high it can never bound a runaway loop within the token budget.
  it('sizes turns so the turn cap is the limit that normally trips first', () => {
    const realisticTokensPerTurn = 30_000;
    assert.ok(
      DEFAULT_BUDGET.turns! * realisticTokensPerTurn < DEFAULT_BUDGET.tokens!,
      `${DEFAULT_BUDGET.turns} turns at ${realisticTokensPerTurn} tokens/turn exceeds the ${DEFAULT_BUDGET.tokens}-token budget`,
    );
  });
});

describe('FREEHAND_DEFAULT_BUDGET', () => {
  it('is a combined 20,000,000-token / 30-turn budget', () => {
    assert.deepEqual(FREEHAND_DEFAULT_BUDGET, { tokens: 20_000_000, turns: 30 });
    assert.equal(formatBudget(FREEHAND_DEFAULT_BUDGET), '20m tokens / 30 turns');
  });

  it('keeps its prompt prefill in sync with its token count', () => {
    assert.deepEqual(parseBudget(FREEHAND_BUDGET_PROMPT_DEFAULT), { tokens: FREEHAND_DEFAULT_BUDGET.tokens });
  });
});

describe('budgetAcknowledgementAction', () => {
  it('exits for blank input, cancellation, and quit commands', () => {
    for (const value of [null, '', '   ', '/q', '/QUIT', '/quit', '/exit', '/bye']) {
      assert.equal(budgetAcknowledgementAction(value), 'exit', JSON.stringify(value));
    }
  });

  it('rejects new prompts with the exact budget response', () => {
    for (const value of ['next task', '!ls', ' q ']) {
      assert.equal(budgetAcknowledgementAction(value), 'reject', value);
    }
    assert.equal(BUDGET_REACHED_RESPONSE, 'BUDGET reaches');
  });
});

describe('formatBudget', () => {
  it('formats a turns-only budget', () => {
    assert.equal(formatBudget({ turns: 20 }), '20 turns');
  });

  it('formats a tokens-only budget', () => {
    assert.equal(formatBudget({ tokens: 50_000 }), '50,000 tokens');
  });

  it('formats a combined budget as "tokens / turns"', () => {
    assert.equal(formatBudget(DEFAULT_BUDGET), '50m tokens / 100 turns');
  });
});

describe('formatStatusUsage', () => {
  it('renders compact used/limit tokens and turns', () => {
    assert.equal(
      formatStatusUsage(969_648, 21, { tokens: 10_000_000, turns: 30 }),
      '969.6k/10m tokens, 21/30 turns',
    );
  });

  it('omits unlimited dimensions', () => {
    assert.equal(formatStatusUsage(20_000_000, 21, { tokens: 50_000_000 }), '20m/50m tokens');
    assert.equal(formatStatusUsage(969_648, 21, { turns: 30 }), '21/30 turns');
  });
});

describe('formatUsage', () => {
  it('renders compact used/limit values for both tokens and turns', () => {
    assert.equal(
      formatUsage(969_648, 21, { tokens: 10_000_000, turns: 30 }),
      'usage: 969.6k tokens / 10m limit and 21 / 30 turns',
    );
    assert.equal(formatUsage(1276, 1, DEFAULT_BUDGET), 'usage: 1.3k tokens / 50m limit and 1 / 100 turns');
  });

  it('compacts million-scale token usage to one decimal place', () => {
    assert.equal(
      formatUsage(1_930_000, 1, DEFAULT_BUDGET),
      'usage: 1.9m tokens / 50m limit and 1 / 100 turns',
    );
    assert.equal(formatUsage(2_000_000, 1, DEFAULT_BUDGET), 'usage: 2m tokens / 50m limit and 1 / 100 turns');
  });

  it('compacts billion- and trillion-scale token usage', () => {
    assert.equal(
      formatUsage(2_500_000_000, 1, DEFAULT_BUDGET),
      'usage: 2.5b tokens / 50m limit and 1 / 100 turns',
    );
    assert.equal(
      formatUsage(3_000_000_000, 1, DEFAULT_BUDGET),
      'usage: 3b tokens / 50m limit and 1 / 100 turns',
    );
    assert.equal(
      formatUsage(2_500_000_000_000, 1, { tokens: 5_000_000_000_000 }),
      'usage: 2.5t tokens / 5t limit',
    );
  });

  it('omits the turn part when the budget has no turn limit', () => {
    assert.equal(formatUsage(1276, 1, { tokens: 50_000 }), 'usage: 1.3k tokens / 50,000 limit');
  });

  it('omits the token part when the budget has no token limit', () => {
    assert.equal(formatUsage(1276, 1, { turns: 20 }), 'usage: 1 / 20 turns');
  });
});

describe('buildSelfModel', () => {
  it('adds the trajectory session header and selects the API-specific base URL', () => {
    const sessionId = '3d6f2c3e-51af-4b52-9e4d-caf8e052043e';
    const cases = [
      ['anthropic-messages', 'http://127.0.0.1:8788'],
      ['openai-completions', 'http://127.0.0.1:8788/v1'],
      ['openai-responses', 'http://127.0.0.1:8788/v1'],
      ['open-responses', 'http://127.0.0.1:8788/v1'],
      ['google-generative-ai', 'http://127.0.0.1:8788/v1beta'],
    ] as const;
    for (const [api, baseUrl] of cases) {
      const model = buildSelfModel('test-alias', 8788, sessionId, api);
      assert.equal(model.api, api);
      assert.equal(model.baseUrl, baseUrl);
      assert.deepEqual(model.headers, { 'x-agent-session-id': sessionId });
    }
  });
});

describe('buildModelPickerItems', () => {
  // getConfiguredModelIds returns target models first, then composite, then
  // schedule aliases — the picker inverts that, so pass them in that original
  // order to prove the reordering actually happens.
  const config: ProxyConfig = {
    models: {
      claude: { base_url: 'https://x', 'target-a': ['target-a', '', ''] } as any,
      gemini: { base_url: 'https://y', 'target-b': ['target-b', '', ''] } as any,
    },
    composite: {
      'cmp-share': { 'target-a': { share: 1 } },
      'cmp-fusion': { 'target-a': { role: 'panel' }, 'target-b': { role: 'judge' } },
    },
    schedule: { 'sched-1': { 'target-a': [] } },
  };
  const inputOrder = ['target-a', 'target-b', 'cmp-share', 'cmp-fusion', 'sched-1'];

  it('lists composite aliases first, then schedule, then target models last', () => {
    const items = buildModelPickerItems(inputOrder, config);
    assert.deepEqual(
      items.map((i) => i.value),
      ['cmp-share', 'cmp-fusion', 'sched-1', 'target-a', 'target-b'],
    );
  });

  it('labels each item with its kind, not the composite mode', () => {
    const items = buildModelPickerItems(inputOrder, config);
    const byValue = Object.fromEntries(items.map((i) => [i.value, i.description]));
    // Both composites get the same label regardless of their differing modes
    // (cmp-fusion is a fusion alias, cmp-share a share alias).
    assert.equal(byValue['cmp-fusion'], 'composite');
    assert.equal(byValue['cmp-share'], 'composite');
    assert.equal(byValue['sched-1'], 'schedule');
    assert.equal(byValue['target-a'], 'target model');
  });

  it('preserves each group\'s relative input order', () => {
    const items = buildModelPickerItems(['target-b', 'target-a', 'cmp-fusion', 'cmp-share'], config);
    assert.deepEqual(
      items.map((i) => i.value),
      ['cmp-fusion', 'cmp-share', 'target-b', 'target-a'],
    );
  });

  it('keeps value and label equal to the alias id so selection still resolves', () => {
    const items = buildModelPickerItems(inputOrder, config);
    for (const item of items) {
      assert.equal(item.label, item.value);
    }
  });

  it('treats an alias absent from composite/schedule as a target model', () => {
    const items = buildModelPickerItems(['unknown-alias'], {});
    assert.deepEqual(items, [{ value: 'unknown-alias', label: 'unknown-alias', description: 'target model' }]);
  });

  it('returns [] for no aliases', () => {
    assert.deepEqual(buildModelPickerItems([], config), []);
  });
});

/** Strip ANSI SGR sequences so assertions compare visible text, not styling. */
const plain = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

describe('RuledInput', () => {
  it('prepends a rule of exactly the render width, made only of ─', () => {
    const lines = new RuledInput(new Input()).render(40);
    assert.equal(plain(lines[0]), '─'.repeat(40));
    // visibleWidth, not length: '─' is East-Asian-Width ambiguous, so this is
    // what actually decides whether the rule can wrap onto a second line.
    assert.equal(visibleWidth(lines[0]), 40);
  });

  it('fills the shared rule according to the consumed token-budget percentage', () => {
    let progress = 0;
    const row = new RuledInput(new Input(), () => progress);
    const rule = () => plain(row.render(100)[0]);

    assert.equal(rule(), '─'.repeat(100));
    progress = 114_100 / 20_000_000;
    assert.equal(rule(), '·' + '─'.repeat(99), 'any consumption rounds up to one visible marker');
    progress = 167_500 / 5_000_000;
    assert.equal(rule(), '·'.repeat(4) + '─'.repeat(96));
    progress = 0.5;
    assert.equal(rule(), '·'.repeat(50) + '─'.repeat(50));
    progress = 1;
    assert.equal(rule(), '·'.repeat(100));
    progress = 2;
    assert.equal(rule(), '·'.repeat(100), 'consumption beyond the budget stays clamped to full');
  });

  it('adds exactly one line and never wraps, at narrow and wide widths', () => {
    for (const width of [1, 5, 40, 200]) {
      const wrapped = new RuledInput(new Input()).render(width);
      const bare = new Input().render(width);
      assert.equal(wrapped.length, bare.length + 1, `width ${width}: line count`);
      assert.equal(visibleWidth(wrapped[0]), width, `width ${width}: rule width`);
    }
  });

  it('hands the inner Input the full width — no columns are subtracted', () => {
    const width = 40;
    const bare = new Input();
    const wrapped = new RuledInput(new Input());
    assert.deepEqual(wrapped.render(width).slice(1), bare.render(width));
  });

  it('keeps the cursor marker on the input line, never on the rule', () => {
    const row = new RuledInput(new Input());
    row.focused = true;
    const lines = row.render(40);
    // The marker must exist at all — the TUI derives the hardware cursor column
    // from it, so a wrapper that lost it would hide the cursor.
    assert.ok(
      lines.slice(1).some((l) => l.includes(CURSOR_MARKER)),
      'cursor marker missing from the input lines',
    );
    assert.equal(lines[0].includes(CURSOR_MARKER), false, 'cursor marker leaked onto the rule');
  });

  it('delegates focused and handleInput to the inner Input', () => {
    const input = new Input();
    const row = new RuledInput(input);
    assert.equal(row.focused, false);
    row.focused = true;
    assert.equal(input.focused, true);
    row.handleInput('abc');
    assert.match(plain(row.render(40).slice(1).join('\n')), /abc/);
  });

  it('renders an empty rule at zero width instead of throwing', () => {
    // String.repeat throws RangeError on a negative count; a pathologically
    // narrow terminal must not take the TUI down with it.
    const lines = new RuledInput(new Input()).render(0);
    assert.equal(lines[0], '');
  });
});

describe('captureConsoleOutput', () => {
  // While the persistent TUI owns the screen, proxy log lines (routed to stderr
  // by the console redirect in src/server.ts) would otherwise be written on top
  // of the '>' prompt row. The contract that matters: capturing diverts every
  // console method before it reaches stderr, and teardown hands the genuine
  // methods back — a capture that failed to restore would silently swallow all
  // later logging. `console` is process-global, so each test restores it.
  const methods = ['log', 'info', 'debug', 'warn', 'error'] as const;

  it('diverts every method that can reach stderr, writing none of it', () => {
    const lines: string[] = [];
    const stderrChunks: string[] = [];
    const realWrite = process.stderr.write;
    process.stderr.write = ((chunk: unknown) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof realWrite;
    try {
      // console.log/info/debug are aliased onto console.error's original
      // function by src/server.ts, so replacing console.error alone would leave
      // the proxy logger's own channel still writing to stderr.
      captureConsoleOutput((line) => lines.push(line));
      for (const method of methods) console[method](`boom-${method}`);
    } finally {
      restoreConsoleOutput();
      process.stderr.write = realWrite;
    }
    assert.deepEqual(lines, methods.map((m) => `boom-${m}`));
    assert.deepEqual(stderrChunks.filter((chunk) => chunk.includes('boom')), []);
  });

  it('splits a multi-line message into one callback per line', () => {
    const lines: string[] = [];
    const realWrite = process.stderr.write;
    process.stderr.write = (() => true) as typeof realWrite;
    try {
      captureConsoleOutput((line) => lines.push(line));
      console.error('first\nsecond\n\nthird');
    } finally {
      restoreConsoleOutput();
      process.stderr.write = realWrite;
    }
    assert.deepEqual(lines, ['first', 'second', 'third']);
  });

  it('restores the original methods on teardown', () => {
    const before = methods.map((m) => console[m]);
    const realWrite = process.stderr.write;
    process.stderr.write = (() => true) as typeof realWrite;
    try {
      captureConsoleOutput(() => {});
      for (const [i, method] of methods.entries()) {
        assert.notEqual(console[method], before[i], `console.${method} was not replaced`);
      }
      restoreConsoleOutput();
    } finally {
      process.stderr.write = realWrite;
    }
    for (const [i, method] of methods.entries()) {
      assert.equal(console[method], before[i], `console.${method} was not restored`);
    }
  });

  it('is idempotent — a second capture never adopts the first as the original', () => {
    // Without the guard, the second call would save the capturing function as
    // the "original" and restoring it would leave the console diverted forever.
    const before = methods.map((m) => console[m]);
    const realWrite = process.stderr.write;
    process.stderr.write = (() => true) as typeof realWrite;
    try {
      captureConsoleOutput(() => {});
      captureConsoleOutput(() => {});
      restoreConsoleOutput();
    } finally {
      process.stderr.write = realWrite;
    }
    for (const [i, method] of methods.entries()) {
      assert.equal(console[method], before[i], `console.${method} was not restored`);
    }
  });
});

describe('setProxyLogRow', () => {
  // The row is one line by contract: a proxy warning that wrapped would push the
  // '─' rule and the '>' prompt down a row mid-session, and two logs sharing the
  // row would concatenate into one unreadable line. Box + TruncatedText is what
  // delivers both properties, so assert them on the real render at the widths a
  // terminal actually reports.
  it('shows only the newest line — the previous one is replaced, not concatenated', () => {
    const row = new Box(0, 0);
    setProxyLogRow(row, 'first warning');
    setProxyLogRow(row, 'second warning');
    const lines = row.render(60);
    assert.equal(lines.length, 1, 'row must stay one line tall');
    assert.match(plain(lines[0]), /second warning/);
    assert.equal(plain(lines[0]).includes('first warning'), false, 'stale line still visible');
  });

  it('renders no row at all before the first log', () => {
    // A blank row here would permanently eat a line of the transcript.
    assert.deepEqual(new Box(0, 0).render(40), []);
  });

  it('truncates a long warning to exactly the render width instead of wrapping', () => {
    for (const width of [10, 30, 120]) {
      const row = new Box(0, 0);
      setProxyLogRow(row, `[WARN] ${'target ladder '.repeat(30)}`);
      const lines = row.render(width);
      assert.equal(lines.length, 1, `width ${width}: wrapped onto a second row`);
      assert.equal(visibleWidth(lines[0]), width, `width ${width}: row is not exactly full width`);
    }
  });

  it('renders the line dimmed, keeping the log visually subordinate to the task', () => {
    const row = new Box(0, 0);
    setProxyLogRow(row, 'x');
    assert.match(row.render(20)[0], /\x1b\[90m/);
  });
});

describe('SPINNER_CHARS', () => {
  // Identity theme: every MarkdownTheme value is a style fn returning its input.
  // These assertions are about line text, not styling, and a Proxy keeps working
  // if pi-tui adds theme keys — unlike a hand-built partial object.
  const theme = new Proxy({} as MarkdownTheme, { get: () => (t: string) => t });
  const dimStyle = { color: (t: string) => t };

  /** Render `${frame} ${text}` the way the in-flight task line does, and return its first visible char. */
  function leadChar(frame: string): string {
    const md = new Markdown(`${frame} run the tests`, 1, 1, theme, dimStyle);
    const line = md.render(60).map(plain).find((l) => l.trim() !== '');
    assert.ok(line, `no rendered line for frame ${JSON.stringify(frame)}`);
    return line!.trimStart()[0];
  }

  it('holds the ·✢✶✳✻✽ frames in order, unescaped because none is Markdown-significant', () => {
    assert.deepEqual(SPINNER_CHARS, ['·', '✢', '✶', '✳', '✻', '✽']);
  });

  it('renders every frame literally as the leading character of the task line', () => {
    for (let i = 0; i < SPINNER_CHARS.length; i++) {
      assert.equal(
        leadChar(SPINNER_CHARS[i]),
        SPINNER_CHARS[i],
        `frame ${JSON.stringify(SPINNER_CHARS[i])} did not render literally`,
      );
    }
  });

  it('regression: an unescaped "+" is Markdown list syntax and renders as "-"', () => {
    // No shipped frame is a list marker, but this is the trap if one is ever
    // added: passing a bare `+` to Markdown silently draws a `-` bullet, which
    // is what a retired five-frame `\ | / + -` set did before the current six.
    assert.equal(leadChar('+'), '-');
    assert.equal(leadChar('\\+'), '+');
  });

  it('regression: unescaped list markers wrap with a hanging indent, which no shipped frame is', () => {
    // `-` is the subtle one: a list bullet is also drawn as `-`, so leadChar
    // cannot tell it apart from a paragraph. What differs is the wrap — a list
    // item indents its continuation lines, a paragraph does not. On a long task
    // description that shows up as the text jumping sideways whenever the
    // spinner reaches the `+` or `-` frame.
    const text = 'a task description long enough to wrap across several lines in the terminal';
    /** Indent of the second visible line, i.e. where wrapped text resumes. */
    const wrapIndent = (frame: string): number => {
      const lines = new Markdown(`${frame} ${text}`, 1, 1, theme, dimStyle)
        .render(40)
        .map(plain)
        .filter((l) => l.trim() !== '');
      assert.ok(lines.length > 1, `text did not wrap for frame ${JSON.stringify(frame)}`);
      return lines[1].length - lines[1].trimStart().length;
    };

    const paragraph = wrapIndent('\\'); // inert frame: the paragraph baseline
    assert.equal(wrapIndent('-'), paragraph + 2, 'unescaped "-" should still be a list item');
    assert.equal(wrapIndent('+'), paragraph + 2, 'unescaped "+" should still be a list item');
    for (const frame of SPINNER_CHARS) {
      assert.equal(
        wrapIndent(frame),
        paragraph,
        `frame ${JSON.stringify(frame)} wraps unlike a paragraph`,
      );
    }
  });
});

describe('agentTitleGlyph', () => {
  it('starts on π and holds it for 14 ticks, then cycles o,u,n', () => {
    // Ticks are 1-based: startTuiSpinner increments spinnerTick before its first
    // glyph, so tick 0 never reaches this function.
    const seq = Array.from({ length: 23 }, (_, i) => agentTitleGlyph(i + 1));
    assert.deepEqual(seq, [...Array(14).fill('π'), 'o', 'o', 'o', 'u', 'u', 'u', 'n', 'n', 'n']);
  });

  it('repeats that 23-tick cycle', () => {
    // The cycle is the property the animation depends on, so assert it separately
    // from the first cycle's exact contents.
    for (let tick = 1; tick <= 23; tick++) {
      assert.equal(agentTitleGlyph(tick + 23), agentTitleGlyph(tick), `tick ${tick} does not repeat`);
    }
  });

  it('returns only π, o, u, or n, for every tick', () => {
    for (let tick = 1; tick <= 200; tick++) {
      assert.ok(
        ['π', 'o', 'u', 'n'].includes(agentTitleGlyph(tick)),
        `unexpected glyph at tick ${tick}`,
      );
    }
  });
});

describe('agentInputPrompt', () => {
  it('shows a plain > prompt in follow-up mode while idle', () => {
    assert.equal(agentInputPrompt(false, null), '> ');
  });

  it('badges steer mode with ⚡ while idle', () => {
    assert.equal(agentInputPrompt(true, null), '⚡> ');
  });

  it('uses the busy frame instead of > while running', () => {
    assert.equal(agentInputPrompt(false, '⠇'), '⠇ ');
    assert.equal(agentInputPrompt(true, '⠇'), '⚡⠇ ');
  });

  it('swaps > for ! while the input carries the shell prefix', () => {
    assert.equal(agentInputPrompt(false, null, true), '! ');
    assert.equal(agentInputPrompt(true, null, true), '⚡! ');
  });
});

describe('looksLikeDiff', () => {
  const DIFF = '--- a/f.ts\n+++ b/f.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n context';

  it('is true for unified diff output (git diff, diff -u)', () => {
    assert.equal(looksLikeDiff(DIFF), true);
  });

  it('is false for plain prose and empty output', () => {
    assert.equal(looksLikeDiff('just some words\nacross lines'), false);
    assert.equal(looksLikeDiff(''), false);
  });

  it('is false when only one marker kind is present (--help listings have only -)', () => {
    assert.equal(looksLikeDiff('Usage: cmd [options]\n  -h, --help  show help'), false);
    assert.equal(looksLikeDiff('+++ b/f.ts only additions'), false);
  });
});

describe('DiffText', () => {
  const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

  it('paints - lines green and + lines red, keeping their exact characters', () => {
    const rows = new DiffText('-removed\n+added\n context').render(80);
    assert.equal(rows.length, 3);
    assert.ok(rows[0].startsWith('\x1b[32m'), 'removed line should open green foreground');
    assert.ok(rows[1].startsWith('\x1b[31m'), 'added line should open red foreground');
    assert.ok(rows[2].startsWith('\x1b[2m'), 'context line should be dim');
    assert.equal(stripAnsi(rows[0]), '-removed');
    assert.equal(stripAnsi(rows[1]), '+added');
    assert.equal(stripAnsi(rows[2]), ' context');
  });

  it('does not mangle indentation the way Markdown bullets did', () => {
    const rows = new DiffText('-    indented removal').render(80);
    assert.equal(stripAnsi(rows[0]), '-    indented removal');
  });

  it('colors only the text — rows are unpadded and end with a reset', () => {
    const rows = new DiffText('-x').render(20);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].endsWith('\x1b[0m'));
    assert.equal(stripAnsi(rows[0]), '-x');
  });

  it('wraps long lines, continuing the line color on every wrapped row', () => {
    const long = '+' + 'a'.repeat(50);
    const rows = new DiffText(long).render(30);
    assert.ok(rows.length > 1, '50-char line should wrap at width 30');
    for (const row of rows) assert.ok(row.startsWith('\x1b[31m'), 'every wrapped row keeps the red foreground');
    assert.equal(stripAnsi(rows.join('')), long, 'wrapping preserves all characters');
  });

  it('renders nothing at zero width', () => {
    assert.deepEqual(new DiffText('-x\n+y').render(0), []);
  });
});

describe('output trimming before Markdown', () => {
  // Identity theme: every MarkdownTheme value is a style fn returning its input.
  const theme = new Proxy({} as MarkdownTheme, { get: () => (t: string) => t });
  const dimStyle = { color: (t: string) => t };

  /**
   * Markdown always emits one blank row above the paragraph as its own top
   * margin — even `"hello world"` renders at index 1. So "no leading blanks"
   * means exactly MARGIN, never zero.
   */
  const MARGIN = 1;

  function render(src: string): string[] {
    return new Markdown(src, 1, 1, theme, dimStyle).render(40).map(plain);
  }

  /** Leading-blank count, whether a ``` fence appeared, and the first visible line. */
  function lead(src: string): { blanks: number; fenced: boolean; first: string } {
    const lines = render(src);
    const idx = lines.findIndex((l) => l.trim() !== '');
    assert.notEqual(idx, -1, `nothing visible rendered for ${JSON.stringify(src)}`);
    return { blanks: idx, fenced: lines.some((l) => l.includes('```')), first: lines[idx].replace(/\s+$/, '') };
  }

  it('baseline: plain text carries exactly one blank row of component margin', () => {
    assert.deepEqual(lead('hello world'), { blanks: MARGIN, fenced: false, first: ' hello world' });
  });

  it('regression: untrimmed 4-space-indented output becomes a Markdown code block', () => {
    // This is the trap trimming exists to avoid. `ls` output like "    a.ts"
    // starts at column 4, which Markdown reads as an indented code block and
    // pi-tui draws inside ``` fences — so ordinary command output was rendered
    // as syntax-highlighted code.
    const raw = lead('    file1\n    file2');
    assert.equal(raw.fenced, true, 'raw 4-space output should fence');
    assert.equal(raw.first, ' ```', 'raw output should open with a fence line');
  });

  it('trims command output to the margin, with no fence and no source indentation', () => {
    // Cases are the shapes real shell output takes: a tree/ls listing that
    // starts indented, output preceded by blank lines, and a padded one-liner.
    const cases: Array<[string, string, string]> = [
      ['4-space indented', '    file1\n    file2', ' file1'],
      ['leading newlines', '\n\n\nDone in 1.2s\n', ' Done in 1.2s'],
      ['leading spaces', '   ok\n', ' ok'],
    ];
    for (const [name, src, wantFirst] of cases) {
      assert.deepEqual(lead(src.trim()), { blanks: MARGIN, fenced: false, first: wantFirst }, name);
    }
  });

  it('trims leading blank lines from streamed agent output', () => {
    // The agent path uses trimStart, not trim: trailing whitespace is
    // provisional mid-stream, and Markdown's two-space soft break would
    // flicker if it were stripped on every delta.
    const raw = lead('\n\nI fixed the bug.');
    const trimmed = lead('\n\nI fixed the bug.'.trimStart());
    assert.equal(raw.blanks, MARGIN + 1, 'untrimmed reply should show an extra blank row');
    assert.equal(trimmed.blanks, MARGIN, 'trimStart should leave only the component margin');
    assert.equal(trimmed.first, ' I fixed the bug.');
  });

  it('preserves interior indentation that the author intended', () => {
    // Trimming only removes leading whitespace; a nested listing keeps its
    // indentation instead of being flattened to column 1. Rendered lines are
    // right-padded to the full width, so compare visible text only.
    const lines = render('src\n    a.ts\n    b.ts'.trim())
      .filter((l) => l.trim() !== '')
      .map((l) => l.replace(/\s+$/, ''));
    assert.deepEqual(lines, [' src', '     a.ts', '     b.ts']);
    assert.equal(lead('src\n    a.ts\n    b.ts'.trim()).fenced, false);
  });

  it('still renders an intended code block as a code block after trimming', () => {
    // trimStart must not flatten real Markdown structure: a reply that opens
    // with prose and then indents a code block keeps it as a code block.
    assert.equal(lead("Here's the code:\n\n    indented thing".trim()).fenced, true);
  });
});

describe('startAgentSession cancellation', () => {
  it('cancels the first prompt, records the trajectory, and restores global state', { timeout: 5000 }, async () => {
    const { ProcessTerminal } = await import('@earendil-works/pi-tui');
    const originalLog = console.log;
    const originalError = console.error;
    const originalWrite = process.stdout.write;
    const originalTerminalStart = ProcessTerminal.prototype.start;
    const originalTerminalStop = ProcessTerminal.prototype.stop;
    const originalTerminalWrite = ProcessTerminal.prototype.write;
    const originalFetch = globalThis.fetch;
    const originalTraj = process.env.TRAJ;
    const originalTmpdir = process.env.TMPDIR;
    const logs: string[] = [];
    const errors: string[] = [];
    const terminalOutput: string[] = [];
    let terminalInput: ((data: string) => void) | undefined;
    let terminalStarts = 0;
    let terminalStops = 0;
    let configLoads = 0;
    let fetchCalls = 0;

    const restoreEnv = (name: 'TRAJ' | 'TMPDIR', value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };

    process.env.TRAJ = '1';
    process.env.TMPDIR = workDir;
    const captureLog = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    const captureError = (...args: unknown[]) => errors.push(args.map(String).join(' '));
    console.log = captureLog;
    console.error = captureError;
    process.stdout.write = ((chunk: unknown) => (originalWrite as (this: NodeJS.WriteStream, value: unknown) => boolean).call(process.stdout, chunk)) as typeof process.stdout.write;
    ProcessTerminal.prototype.start = function (onInput) {
      terminalStarts += 1;
      terminalInput = onInput;
    };
    ProcessTerminal.prototype.stop = function () {
      terminalStops += 1;
    };
    ProcessTerminal.prototype.write = function (data) {
      terminalOutput.push(data);
    };
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('unexpected network request');
    }) as typeof fetch;

    try {
      const { startAgentSession } = await import('../../src/agent-session.js');
      const session = startAgentSession({
        env: {},
        port: 1,
        loadConfig: async () => {
          configLoads += 1;
          return {};
        },
      });

      assert.ok(terminalInput, 'prompt input handler was not installed');
      for (let attempt = 0; attempt < 200 && !terminalOutput.join('').includes('Working directory'); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.match(terminalOutput.join(''), /Working directory/);
      terminalInput('\x03');
      await session;

      assert.equal(configLoads, 0, 'cancelling the working-directory prompt must stop startup');
      assert.equal(fetchCalls, 0);
      assert.equal(console.log, captureLog, 'trajectory logging must restore the console.log active at session entry');
      assert.equal(console.error, captureError, 'trajectory logging must restore the console.error active at session entry');
      assert.equal(terminalStarts, 1);
      assert.equal(terminalStops, 1);
      assert.match(terminalOutput.join(''), /Working directory/);
      assert.ok(logs.some((line) => line.includes('Cancelled — exiting agent session')));
      assert.deepEqual(errors, []);

      const { readdir, readFile } = await import('node:fs/promises');
      const trajectoryFiles = (await readdir(workDir)).filter((name) => /^agent_trajectory-[0-9a-f]{8}\.log$/.test(name));
      assert.equal(trajectoryFiles.length, 1);
      const trajectory = await readFile(join(workDir, trajectoryFiles[0]), 'utf8');
      assert.match(trajectory, /\[LOG\] \[WARN\] No OS-level sandbox/);
      assert.match(trajectory, /\[LOG\] Cancelled — exiting agent session/);
      assert.doesNotMatch(trajectory, /\x1b\[[0-9;]*m/, 'trajectory logs must strip terminal colors');
    } finally {
      ProcessTerminal.prototype.start = originalTerminalStart;
      ProcessTerminal.prototype.stop = originalTerminalStop;
      ProcessTerminal.prototype.write = originalTerminalWrite;
      console.log = originalLog;
      console.error = originalError;
      process.stdout.write = originalWrite;
      globalThis.fetch = originalFetch;
      restoreEnv('TRAJ', originalTraj);
      restoreEnv('TMPDIR', originalTmpdir);
    }
  });
});

describe('probeSkillsCli', () => {
  it('invokes npx with --no-install --offline and passes cwd, timeout, and signal', async () => {
    const calls: Array<{ file: string; args: readonly string[]; options: any }> = [];
    const controller = new AbortController();
    const fakeExec = ((file: string, args: readonly string[], options: any, cb: (err: Error | null) => void) => {
      calls.push({ file, args, options });
      cb(null);
      return {} as any;
    }) as any;

    const ok = await probeSkillsCli(workDir, { signal: controller.signal, execFileFn: fakeExec });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'npx');
    assert.deepEqual(calls[0].args, ['--no-install', '--offline', '--', 'skills', '--version']);
    assert.deepEqual(calls[0].args, [...SKILLS_CLI_PROBE_ARGS]);
    assert.equal(calls[0].options.cwd, workDir);
    assert.equal(calls[0].options.timeout, 15_000);
    assert.equal(calls[0].options.signal, controller.signal);
  });

  it('returns false when execFile reports an error', async () => {
    const fakeExec = ((_file: string, _args: readonly string[], _options: any, cb: (err: Error | null) => void) => {
      cb(new Error('ENOTCACHED'));
      return {} as any;
    }) as any;

    const ok = await probeSkillsCli(workDir, { execFileFn: fakeExec });
    assert.equal(ok, false);
  });

  it('returns false immediately without spawning when signal is already aborted', async () => {
    let called = false;
    const controller = new AbortController();
    controller.abort();
    const fakeExec = (() => {
      called = true;
      return {} as any;
    }) as any;

    const ok = await probeSkillsCli(workDir, { signal: controller.signal, execFileFn: fakeExec });
    assert.equal(ok, false);
    assert.equal(called, false);
  });

  it('detects a locally installed skills binary offline without hitting the network', { timeout: 5000 }, async () => {
    if (IS_WIN32) return;
    const { chmodSync } = await import('node:fs');
    const localBinDir = join(workDir, 'node_modules', '.bin');
    mkdirSync(localBinDir, { recursive: true });
    const skillsBin = join(localBinDir, 'skills');
    writeFileSync(skillsBin, '#!/bin/sh\necho "1.0.0"\n');
    chmodSync(skillsBin, 0o755);

    const ok = await probeSkillsCli(workDir);
    assert.equal(ok, true);
  });
});

describe('startAgentSession startup validation', () => {
  it('submits a working directory, overlaps offline skills probe, and reaches model-config check without blocking', { timeout: 5000 }, async () => {
    const { ProcessTerminal } = await import('@earendil-works/pi-tui');
    const { chmodSync } = await import('node:fs');
    const originalLog = console.log;
    const originalError = console.error;
    const originalTerminalStart = ProcessTerminal.prototype.start;
    const originalTerminalStop = ProcessTerminal.prototype.stop;
    const originalTerminalWrite = ProcessTerminal.prototype.write;
    const originalFetch = globalThis.fetch;
    const originalPath = process.env.PATH;
    const originalTraj = process.env.TRAJ;
    const logs: string[] = [];
    const errors: string[] = [];
    const terminalOutput: string[] = [];
    let terminalInput: ((data: string) => void) | undefined;
    let terminalStarts = 0;
    let terminalStops = 0;
    let configLoads = 0;
    let fetchCalls = 0;

    const mockBin = join(workDir, 'mock-bin');
    mkdirSync(mockBin);
    const npxPath = join(mockBin, process.platform === 'win32' ? 'npx.cmd' : 'npx');
    // Sleep 10s so we prove startup doesn't wait for the probe before loading
    // config / aborting on missing models, and that early exit aborts the
    // in-flight probe cleanly.
    writeFileSync(
      npxPath,
      process.platform === 'win32'
        ? '@echo off\r\nexit /b 1\r\n'
        : '#!/bin/sh\nsleep 10\nexit 1\n',
    );
    chmodSync(npxPath, 0o755);
    process.env.PATH = `${mockBin}${process.platform === 'win32' ? ';' : ':'}${originalPath ?? ''}`;
    process.env.TRAJ = '0';
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
    ProcessTerminal.prototype.start = function (onInput) {
      terminalStarts += 1;
      terminalInput = onInput;
    };
    ProcessTerminal.prototype.stop = function () {
      terminalStops += 1;
    };
    ProcessTerminal.prototype.write = function (data) {
      terminalOutput.push(data);
    };
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('unexpected network request');
    }) as typeof fetch;

    try {
      const { startAgentSession } = await import('../../src/agent-session.js');
      const startedAt = Date.now();
      const session = startAgentSession({
        env: {},
        port: 1,
        loadConfig: async () => {
          configLoads += 1;
          return { models: {} };
        },
      });

      assert.ok(terminalInput, 'working-directory input handler was not installed');
      for (let attempt = 0; attempt < 200 && !terminalOutput.join('').includes('Working directory'); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      terminalInput('\x15');
      terminalInput(workDir);
      terminalInput('\r');

      let confirmedSkills = false;
      for (let attempt = 0; attempt < 400; attempt += 1) {
        if (!confirmedSkills && terminalOutput.join('').includes('Select skills to load')) {
          terminalInput('\r');
          confirmedSkills = true;
        }
        if (errors.some((line) => line.includes('No models configured'))) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await session;
      const elapsedMs = Date.now() - startedAt;

      assert.equal(configLoads, 1);
      assert.equal(fetchCalls, 0);
      assert.ok(elapsedMs < 4000, `expected early abort not to wait on 10s probe, took ${elapsedMs}ms`);
      assert.ok(!logs.some((line) => line.includes('checking "skills" CLI')), 'must not print blocking skills probe notice');
      assert.ok(!logs.some((line) => line.includes('skills" CLI not found')), 'probe result must not be awaited before engine construction');
      assert.ok(errors.some((line) => line.includes('No models configured')));
      assert.equal(terminalStarts, terminalStops, 'every prompt screen must be stopped');
      assert.ok(terminalStarts >= 1);
    } finally {
      ProcessTerminal.prototype.start = originalTerminalStart;
      ProcessTerminal.prototype.stop = originalTerminalStop;
      ProcessTerminal.prototype.write = originalTerminalWrite;
      console.log = originalLog;
      console.error = originalError;
      globalThis.fetch = originalFetch;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalTraj === undefined) delete process.env.TRAJ;
      else process.env.TRAJ = originalTraj;
    }
  });

  it('reaches the model picker without waiting on a slow skills CLI probe', { timeout: 5000 }, async () => {
    const { ProcessTerminal } = await import('@earendil-works/pi-tui');
    const { chmodSync } = await import('node:fs');
    const originalLog = console.log;
    const originalError = console.error;
    const originalTerminalStart = ProcessTerminal.prototype.start;
    const originalTerminalStop = ProcessTerminal.prototype.stop;
    const originalTerminalWrite = ProcessTerminal.prototype.write;
    const originalPath = process.env.PATH;
    const originalTraj = process.env.TRAJ;
    const terminalOutput: string[] = [];
    let terminalInput: ((data: string) => void) | undefined;
    let terminalStarts = 0;
    let terminalStops = 0;

    const mockBin = join(workDir, 'mock-bin');
    mkdirSync(mockBin);
    const npxPath = join(mockBin, process.platform === 'win32' ? 'npx.cmd' : 'npx');
    writeFileSync(
      npxPath,
      process.platform === 'win32'
        ? '@echo off\r\nexit /b 1\r\n'
        : '#!/bin/sh\nsleep 10\nexit 1\n',
    );
    chmodSync(npxPath, 0o755);
    process.env.PATH = `${mockBin}${process.platform === 'win32' ? ';' : ':'}${originalPath ?? ''}`;
    process.env.TRAJ = '0';
    console.log = () => {};
    console.error = () => {};
    ProcessTerminal.prototype.start = function (onInput) {
      terminalStarts += 1;
      terminalInput = onInput;
    };
    ProcessTerminal.prototype.stop = function () {
      terminalStops += 1;
    };
    ProcessTerminal.prototype.write = function (data) {
      terminalOutput.push(data);
    };

    try {
      const { startAgentSession } = await import('../../src/agent-session.js');
      const startedAt = Date.now();
      const session = startAgentSession({
        env: {},
        port: 1,
        loadConfig: async () => ({
          models: {
            default: {
              base_url: 'http://127.0.0.1:1',
              upstream_mode: 'anthropic-messages',
              api_key: 'test-key',
              sample: { target: 'sample-upstream' },
            },
          },
        }),
      });

      for (let attempt = 0; attempt < 200 && !terminalOutput.join('').includes('Working directory'); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      terminalInput!('\x15');
      terminalInput!(workDir);
      terminalInput!('\r');

      let confirmedSkills = false;
      let confirmedEndpoint = false;
      let sawModelPicker = false;
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const rendered = terminalOutput.join('');
        if (!confirmedSkills && rendered.includes('Select skills to load')) {
          terminalInput!('\r');
          confirmedSkills = true;
        }
        if (!confirmedEndpoint && rendered.includes('Select endpoint schema')) {
          terminalInput!('\r'); // accept default schema
          confirmedEndpoint = true;
        }
        if (rendered.includes('Select a model')) {
          sawModelPicker = true;
          terminalInput!('\x1b'); // Esc to cancel at model picker
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await session;
      const elapsedMs = Date.now() - startedAt;

      assert.equal(confirmedEndpoint, true, 'endpoint schema picker must render before the model picker');
      assert.equal(sawModelPicker, true, 'model picker must render without waiting for skills probe');
      assert.ok(elapsedMs < 4000, `expected model picker + cancel not to wait on 10s probe, took ${elapsedMs}ms`);
      assert.equal(terminalStarts, terminalStops);
    } finally {
      ProcessTerminal.prototype.start = originalTerminalStart;
      ProcessTerminal.prototype.stop = originalTerminalStop;
      ProcessTerminal.prototype.write = originalTerminalWrite;
      console.log = originalLog;
      console.error = originalError;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalTraj === undefined) delete process.env.TRAJ;
      else process.env.TRAJ = originalTraj;
    }
  });

  it('skips the model picker and verifies the preselected --model in interactive mode', { timeout: 5000 }, async () => {
    const { createServer } = await import('node:http');
    const { chmodSync } = await import('node:fs');
    const { ProcessTerminal } = await import('@earendil-works/pi-tui');
    const originalLog = console.log;
    const originalError = console.error;
    const originalTerminalStart = ProcessTerminal.prototype.start;
    const originalTerminalStop = ProcessTerminal.prototype.stop;
    const originalTerminalWrite = ProcessTerminal.prototype.write;
    const originalPath = process.env.PATH;
    const originalTraj = process.env.TRAJ;
    const terminalOutput: string[] = [];
    const requests: Array<{ path: string; body: any }> = [];
    let terminalInput: ((data: string) => void) | undefined;
    let terminalStarts = 0;
    let terminalStops = 0;

    const mockBin = join(workDir, 'mock-bin-preselect');
    mkdirSync(mockBin);
    const npxPath = join(mockBin, process.platform === 'win32' ? 'npx.cmd' : 'npx');
    writeFileSync(npxPath, process.platform === 'win32' ? '@echo off\r\nexit /b 1\r\n' : '#!/bin/sh\nexit 1\n');
    chmodSync(npxPath, 0o755);
    process.env.PATH = `${mockBin}${process.platform === 'win32' ? ';' : ':'}${originalPath ?? ''}`;
    process.env.TRAJ = '0';

    const upstream = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        requests.push({ path: req.url ?? '', body: JSON.parse(body) });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end([
          'event: message_start',
          'data: {"type":"message_start","message":{"id":"msg_preselect","type":"message","role":"assistant","model":"sample","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}}',
          '',
          'event: content_block_start',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
          '',
          'event: content_block_delta',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
          '',
          'event: content_block_stop',
          'data: {"type":"content_block_stop","index":0}',
          '',
          'event: message_delta',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}',
          '',
          'event: message_stop',
          'data: {"type":"message_stop"}',
          '',
        ].join('\n'));
      });
    });
    await new Promise<void>((resolveListen) => upstream.listen(0, '127.0.0.1', resolveListen));
    const address = upstream.address();
    assert.ok(address && typeof address === 'object');

    console.log = () => {};
    console.error = () => {};
    ProcessTerminal.prototype.start = function (onInput) {
      terminalStarts += 1;
      terminalInput = onInput;
    };
    ProcessTerminal.prototype.stop = function () {
      terminalStops += 1;
    };
    ProcessTerminal.prototype.write = function (data) {
      terminalOutput.push(data);
    };

    try {
      const { startAgentSession } = await import('../../src/agent-session.js');
      const session = startAgentSession({
        env: {},
        port: address.port,
        defaultModel: 'sample',
        loadConfig: async () => ({
          models: {
            default: {
              base_url: `http://127.0.0.1:${address.port}`,
              upstream_mode: 'anthropic-messages',
              api_key: 'test-key',
              sample: { target: 'sample-upstream' },
            },
          },
        }),
      });

      for (let attempt = 0; attempt < 200 && !terminalOutput.join('').includes('Working directory'); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      terminalInput!('\x15');
      terminalInput!(workDir);
      terminalInput!('\r');

      let confirmedSkills = false;
      let confirmedEndpoint = false;
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const rendered = terminalOutput.join('');
        if (!confirmedSkills && rendered.includes('Select skills to load')) {
          terminalInput!('\r');
          confirmedSkills = true;
        }
        if (!confirmedEndpoint && rendered.includes('Select endpoint schema')) {
          terminalInput!('\r'); // accept default schema
          confirmedEndpoint = true;
        }
        if (rendered.includes('Set task budget')) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // Cancel at the budget prompt to end the session.
      terminalInput!('\x1b');
      await session;

      assert.equal(terminalOutput.join('').includes('Select a model'), false, 'preselected --model must skip the interactive model picker');
      assert.equal(confirmedEndpoint, true, 'schema picker still shows when --endpoint is not given');
      assert.equal(requests.length, 1, 'verification must reach the upstream exactly once before the task');
      assert.equal(new URL(requests[0].path, 'http://loopback').pathname, '/v1/messages');
      assert.equal(requests[0].body.model, 'sample', 'verification must use the preselected model');
      assert.equal(terminalStarts, terminalStops, 'every prompt screen must be stopped');
    } finally {
      ProcessTerminal.prototype.start = originalTerminalStart;
      ProcessTerminal.prototype.stop = originalTerminalStop;
      ProcessTerminal.prototype.write = originalTerminalWrite;
      console.log = originalLog;
      console.error = originalError;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalTraj === undefined) delete process.env.TRAJ;
      else process.env.TRAJ = originalTraj;
      await new Promise<void>((resolveClose, rejectClose) => {
        upstream.close((error) => error ? rejectClose(error) : resolveClose());
        upstream.closeAllConnections();
      });
    }
  });
});

describe('startAgentSession non-TUI mode', () => {
  it('runs the requested model and prompt over loopback HTTP and prints only the reply to stdout', { timeout: 5000 }, async () => {
    const { createServer } = await import('node:http');
    const { chmodSync, readFileSync } = await import('node:fs');
    const { ProcessTerminal } = await import('@earendil-works/pi-tui');
    const originalLog = console.log;
    const originalError = console.error;
    const originalWrite = process.stdout.write;
    const originalTerminalStart = ProcessTerminal.prototype.start;
    const originalPath = process.env.PATH;
    const originalTraj = process.env.TRAJ;
    const logs: string[] = [];
    const errors: string[] = [];
    const output: string[] = [];
    const requests: Array<{ path: string; body: any }> = [];
    let terminalStarts = 0;

    const probeArgsFile = join(workDir, 'headless-npx-args.txt');
    const mockBin = join(workDir, 'mock-bin');
    mkdirSync(mockBin);
    const npxPath = join(mockBin, process.platform === 'win32' ? 'npx.cmd' : 'npx');
    writeFileSync(
      npxPath,
      process.platform === 'win32'
        ? `@echo off\r\necho %* > "${probeArgsFile}"\r\nexit /b 1\r\n`
        : `#!/bin/sh\nprintf '%s\\n' "$*" > "${probeArgsFile}"\nexit 1\n`,
    );
    chmodSync(npxPath, 0o755);
    process.env.PATH = `${mockBin}${process.platform === 'win32' ? ';' : ':'}${originalPath ?? ''}`;
    process.env.TRAJ = '0';

    const upstream = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        requests.push({ path: req.url ?? '', body: JSON.parse(body) });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end([
          'event: message_start',
          'data: {"type":"message_start","message":{"id":"msg_test","type":"message","role":"assistant","model":"sample","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}}',
          '',
          'event: content_block_start',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
          '',
          'event: content_block_delta',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"one-shot ok"}}',
          '',
          'event: content_block_stop',
          'data: {"type":"content_block_stop","index":0}',
          '',
          'event: message_delta',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}',
          '',
          'event: message_stop',
          'data: {"type":"message_stop"}',
          '',
        ].join('\n'));
      });
    });
    await new Promise<void>((resolveListen) => upstream.listen(0, '127.0.0.1', resolveListen));
    const address = upstream.address();
    assert.ok(address && typeof address === 'object');

    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
    process.stdout.write = ((chunk: unknown, ...args: unknown[]) => {
      if (chunk === 'one-shot ok' || chunk === '\n') {
        output.push(chunk);
        const callback = args.find((arg): arg is (error?: Error | null) => void => typeof arg === 'function');
        callback?.();
        return true;
      }
      return (originalWrite as (this: NodeJS.WriteStream, value: unknown, ...rest: unknown[]) => boolean).call(process.stdout, chunk, ...args);
    }) as typeof process.stdout.write;
    ProcessTerminal.prototype.start = function () {
      terminalStarts += 1;
      throw new Error('non-TUI mode must not start a terminal');
    };

    try {
      const { startAgentSession } = await import('../../src/agent-session.js');
      await startAgentSession({
        env: {},
        port: address.port,
        model: 'sample',
        prompt: 'Run this task',
        loadConfig: async () => ({
          models: {
            default: {
              base_url: 'http://127.0.0.1:1',
              upstream_mode: 'anthropic-messages',
              api_key: 'test-key',
              sample: { target: 'sample-upstream' },
            },
          },
        }),
      });

      assert.equal(output.join(''), 'one-shot ok\n');
      assert.equal(terminalStarts, 0);
      assert.deepEqual(errors, []);
      assert.equal(requests.length, 1);
      assert.equal(new URL(requests[0].path, 'http://loopback').pathname, '/v1/messages');
      assert.equal(requests[0].body.model, 'sample');
      assert.equal(requests[0].body.messages.at(-1).content[0].text, 'Run this task');
      assert.ok(requests[0].body.tools.some((tool: { name: string }) => tool.name === 'read_file'));
      assert.ok(!requests[0].body.tools.some((tool: { name: string }) => tool.name === 'find_skill' || tool.name === 'add_skill'));
      assert.ok(logs.some((line) => line.includes('No OS-level sandbox')));
      assert.equal(
        logs.filter((line) => line.includes('skills" CLI not found')).length,
        1,
        'skills CLI unavailable warning must be emitted exactly once across engine builds',
      );
      assert.match(readFileSync(probeArgsFile, 'utf8').trim(), /--no-install --offline -- skills --version/);
    } finally {
      ProcessTerminal.prototype.start = originalTerminalStart;
      console.log = originalLog;
      console.error = originalError;
      process.stdout.write = originalWrite;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalTraj === undefined) delete process.env.TRAJ;
      else process.env.TRAJ = originalTraj;
      await new Promise<void>((resolveClose, rejectClose) => {
        upstream.close((error) => error ? rejectClose(error) : resolveClose());
        upstream.closeAllConnections();
      });
    }
  });

  it('runs a FreeHand task over OpenAI Completions with only the bash tool', { timeout: 5000 }, async () => {
    const { createServer } = await import('node:http');
    const { ProcessTerminal } = await import('@earendil-works/pi-tui');
    const originalLog = console.log;
    const originalError = console.error;
    const originalWrite = process.stdout.write;
    const originalTerminalStart = ProcessTerminal.prototype.start;
    const originalTraj = process.env.TRAJ;
    const errors: string[] = [];
    const output: string[] = [];
    const requests: Array<{ path: string; headers: any; body: any }> = [];
    let terminalStarts = 0;

    const upstream = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        requests.push({ path: req.url ?? '', headers: req.headers, body: JSON.parse(body) });
        const toolTurn = requests.length === 1;
        const contentEvents = toolTurn ? [
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'call_budget_status',
                  type: 'function',
                  function: {
                    name: 'bash',
                    arguments: JSON.stringify({
                      command: `node -e "process.stdout.write('tool ok')"`,
                      description: 'Advance to the budgeted status turn',
                    }),
                  },
                }],
              },
            }],
          },
        ] : [
          { choices: [{ delta: { content: 'one-shot ' } }] },
          { choices: [{ delta: { content: 'freehand ok' } }] },
        ];
        const events = [
          ...contentEvents,
          { choices: [{ delta: {}, finish_reason: toolTurn ? 'tool_calls' : 'stop' }] },
          {
            choices: [],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 3,
              prompt_tokens_details: { cached_tokens: 1, cache_write_tokens: 0 },
            },
          },
        ];
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`);
      });
    });
    await new Promise<void>((resolveListen) => upstream.listen(0, '127.0.0.1', resolveListen));
    const address = upstream.address();
    assert.ok(address && typeof address === 'object');

    console.log = () => {};
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
    process.stdout.write = ((chunk: unknown, ...args: unknown[]) => {
      if (chunk === 'one-shot ' || chunk === 'freehand ok' || chunk === '\n') {
        output.push(chunk);
        const callback = args.find((arg): arg is (error?: Error | null) => void => typeof arg === 'function');
        callback?.();
        return true;
      }
      return (originalWrite as (this: NodeJS.WriteStream, value: unknown, ...rest: unknown[]) => boolean).call(
        process.stdout,
        chunk,
        ...args,
      );
    }) as typeof process.stdout.write;
    ProcessTerminal.prototype.start = function () {
      terminalStarts += 1;
      throw new Error('non-TUI FreeHand mode must not start a terminal');
    };
    process.env.TRAJ = '0';

    try {
      const { startAgentSession } = await import('../../src/agent-session.js');
      await startAgentSession({
        env: {},
        port: address.port,
        model: 'sample',
        prompt: 'Run this FreeHand task',
        engine: 'freehand',
        loadConfig: async () => ({
          models: {
            default: {
              base_url: 'http://127.0.0.1:1',
              upstream_mode: 'anthropic-messages',
              api_key: 'test-key',
              sample: { target: 'sample-upstream' },
            },
          },
        }),
      });

      assert.equal(output.join(''), 'one-shot freehand ok\n');
      assert.equal(terminalStarts, 0);
      assert.deepEqual(errors, []);
      assert.equal(requests.length, 2);
      assert.equal(new URL(requests[0].path, 'http://loopback').pathname, '/v1/chat/completions');
      assert.equal(requests[0].headers.authorization, 'Bearer test-key');
      assert.ok(requests[0].headers['x-agent-session-id']);
      assert.equal(requests[0].body.model, 'sample');
      assert.equal(requests[0].body.messages[0].role, 'system');
      assert.match(requests[0].body.messages[0].content, /editable context/);
      assert.equal(requests[0].body.messages.at(-1).content, 'Run this FreeHand task');
      assert.deepEqual(requests[0].body.tools.map((tool: any) => tool.function.name), ['bash']);
      const status = requests[1].body.messages.find((message: any) => message.content?.startsWith('[harness] turn '));
      assert.match(status.content, /budget 20000000 tokens \/ 30 turns/);
    } finally {
      ProcessTerminal.prototype.start = originalTerminalStart;
      console.log = originalLog;
      console.error = originalError;
      process.stdout.write = originalWrite;
      if (originalTraj === undefined) delete process.env.TRAJ;
      else process.env.TRAJ = originalTraj;
      await new Promise<void>((resolveClose, rejectClose) => {
        upstream.close((error) => error ? rejectClose(error) : resolveClose());
        upstream.closeAllConnections();
      });
    }
  });

  it('routes headless Pi mode through the configured --endpoint schema and rejects FreeHand mismatches', async () => {
    const { createServer } = await import('node:http');
    const requests: Array<{ path: string; body: any }> = [];
    const output: string[] = [];
    const originalLog = console.log;
    const originalWrite = process.stdout.write;
    const originalTraj = process.env.TRAJ;

    const upstream = createServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        requests.push({ path: req.url ?? '', body: JSON.parse(raw) });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          [
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'sample', choices: [{ index: 0, delta: { role: 'assistant', content: 'endpoint ok' }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'sample', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        );
      });
    });
    await new Promise<void>((resolveListen) => upstream.listen(0, '127.0.0.1', resolveListen));
    const address = upstream.address();
    assert.ok(address && typeof address === 'object');

    console.log = () => {};
    process.stdout.write = ((chunk: unknown, ...args: unknown[]) => {
      if (chunk === 'endpoint ok' || chunk === '\n') {
        output.push(chunk);
        const callback = args.find((arg): arg is (error?: Error | null) => void => typeof arg === 'function');
        callback?.();
        return true;
      }
      return (originalWrite as (this: NodeJS.WriteStream, value: unknown, ...rest: unknown[]) => boolean).call(
        process.stdout,
        chunk,
        ...args,
      );
    }) as typeof process.stdout.write;
    process.env.TRAJ = '0';

    try {
      const { startAgentSession } = await import('../../src/agent-session.js');
      const loadConfig = async () => ({
        models: {
          default: {
            base_url: 'http://127.0.0.1:1',
            upstream_mode: 'anthropic-messages' as const,
            api_key: 'test-key',
            sample: { target: 'sample-upstream' },
          },
        },
      });

      await startAgentSession({
        env: {},
        port: address.port,
        model: 'sample',
        prompt: 'Reply via completions',
        engine: 'pi',
        endpoint: 'openai-completions',
        loadConfig,
      });

      assert.equal(output.join(''), 'endpoint ok\n');
      assert.equal(requests.length, 1);
      assert.equal(new URL(requests[0].path, 'http://loopback').pathname, '/v1/chat/completions');

      await assert.rejects(
        () =>
          startAgentSession({
            env: {},
            port: address.port,
            model: 'sample',
            prompt: 'Mismatch',
            engine: 'freehand',
            endpoint: 'openai-responses',
            loadConfig,
          }),
        /FreeHand only supports openai-completions/,
      );
    } finally {
      console.log = originalLog;
      process.stdout.write = originalWrite;
      if (originalTraj === undefined) delete process.env.TRAJ;
      else process.env.TRAJ = originalTraj;
      await new Promise<void>((resolveClose, rejectClose) => {
        upstream.close((error) => error ? rejectClose(error) : resolveClose());
        upstream.closeAllConnections();
      });
    }
  });
});
