/**
 * Built-in agent sessions that use model_proxy_v3's own HTTP server as their LLM
 * provider. AGENT=true starts the interactive flow; --model/--prompt runs one task
 * without a TUI and exits. --agent-engine selects Pi (default) or FreeHand.
 *
 * Interactive flow: pick working directory -> pick endpoint schema -> pick model
 * -> verify with a short prompt -> set a budget (tokens or turns) -> state the task
 * -> run -> summarize file changes -> prompt for a follow-up task (same agent/budget)
 * until blank/budget hit.
 */
import { randomUUID } from 'crypto';
import { access, constants as fsConstants, mkdir, readFile, readdir, stat } from 'fs/promises';
import { closeSync, openSync, writeSync } from 'fs';
import { resolve, relative, join } from 'path';
import { tmpdir, homedir, platform } from 'os';
import { execFile } from 'child_process';
import { format } from 'util';
import {
  ProcessTerminal,
  SelectList,
  type TUI,
  TuiMainScreen,
  Input,
  getKeybindings,
  matchesKey,
  type Component,
  type Focusable,
  type SelectItem,
  Box,
  Spacer,
  Markdown,
  TruncatedText,
  wrapTextWithAnsi,
  type MarkdownTheme,
  type DefaultTextStyle,
} from '@earendil-works/pi-tui';
import { BACKGROUND_CONTEXT, loadSkills, formatSkillInvocation, type Skill } from '@earendil-works/pi-agent-core';
import { NodeExecutionEnv } from '@earendil-works/pi-agent-core/node';
import { createModels, createProvider, type Model } from '@earendil-works/pi-ai';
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
  buildProxyPiModel,
  proxyBaseUrlForApi,
  type AgentEndpointApi,
  type ProxyApiType,
} from './utils/pi-model-catalog.js';
import {
  createPiSessionEngine,
  type AgentEngineKind,
  type SessionEngine,
} from './agent-engine.js';
import { createFreehandSessionEngine } from './freehand-agent.js';

export interface AgentSessionSource {
  env: Env;
  loadConfig: (forceReload?: boolean) => Promise<ProxyConfig>;
  port: number;
  model?: string;
  prompt?: string;
  /** Interactive `--agent` preselect: skip the model picker and verify this alias first. */
  defaultModel?: string;
  engine?: AgentEngineKind;
  endpoint?: AgentEndpointApi;
}

// Dark gray (ANSI 90) wrapper for this session's own status/notice output
// (console.log), so it reads as dimmed background chatter against the
// agent's own streamed reply text. console.error output is left plain —
// those signal actual failures and should stay visually distinct.
function dim(text: string): string {
  return `\x1b[90m${text}\x1b[0m`;
}

// Cross-platform shell resolution: cmd.exe on Windows, sh on Unix.
function getShell(): { command: string; args: string[] } {
  if (platform() === 'win32') {
    return { command: 'cmd', args: ['/c'] };
  }
  return { command: 'sh', args: ['-c'] };
}

/** Run a shell command in the given directory and return its stdout/stderr. */
async function runShellCommand(command: string, cwd: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const shell = getShell();
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      shell.command,
      [...shell.args, command],
      { cwd, timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const signal = (error as (NodeJS.ErrnoException & { signal?: string }) | null)?.signal;
        if (error && signal) {
          rejectPromise(new Error(`Command was killed by signal ${signal} (not a timeout): ${command}`));
          return;
        }
        if (error && typeof error.code === 'string') {
          rejectPromise(new Error(`Failed to run command: ${error.message}`));
          return;
        }
        // ChildProcess from execFile has exitCode
        const child = (error as NodeJS.ErrnoException & { child?: { exitCode: number | null } })?.child;
        const code = child?.exitCode ?? (error ? 1 : 0);
        resolvePromise({ stdout: stdout || '', stderr: stderr || '', code });
      }
    );
  });
}

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;
function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

// TRAJ=true/1 records this session's full console output (status lines, tool
// calls/results, replies) to a flat trajectory log, unrelated to LOG_LEVEL/
// AGENT_MODE's terminal-only dimming above. Path uses os.tmpdir() (not a
// hardcoded /tmp — see the same fix in agent-tools.ts's TMP_ROOT_RAW) so it
// still lands under the real OS temp root when $TMPDIR is set. Opt-in and
// off by default.
//
// The filename carries a per-session random suffix rather than being a fixed,
// predictable path. On Linux os.tmpdir() is normally the shared world-writable
// /tmp, where a fixed name is a symlink-attack target: any local user can
// pre-create it as a link to a file this user can write, and appendFileSync
// follows it — redirecting the whole transcript (task text, file contents in
// tool results) into an attacker-chosen file and clobbering it. A fresh name
// per session also means runs no longer accumulate into one file.
function buildTrajectoryLogPath(): string {
  return join(tmpdir(), `agent_trajectory-${randomUUID().slice(0, 8)}.log`);
}
function isTrajectoryLoggingEnabled(): boolean {
  return process.env.TRAJ === 'true' || process.env.TRAJ === '1';
}

const SYSTEM_PROMPT_FILENAMES = ['AGENTS.md', 'CLAUDE.md'];
const DEFAULT_SYSTEM_PROMPT = 'You are a helpful coding assistant.';
// Explicit end-the-session commands for the follow-up task prompt, alongside
// blank input (both end the loop before the budget is reached).
const QUIT_COMMANDS = new Set(['/q', '/quit', '/exit', '/bye']);

// History management for user inputs (up to 100 entries, excludes command outputs)
const MAX_HISTORY_SIZE = 100;
const inputHistory: string[] = [];
let historyIndex = -1; // -1 means at the "new input" position (end of history)

/** Add a user input to history. Excludes empty strings and command outputs (lines starting with '['). */
function addToHistory(input: string): void {
  const trimmed = input.trim();
  if (!trimmed) return;
  // Don't add command output lines (they start with '[' like '[π shell]')
  if (trimmed.startsWith('[')) return;
  // Don't add quit commands
  if (QUIT_COMMANDS.has(trimmed.toLowerCase())) return;
  // Avoid consecutive duplicates
  if (inputHistory.length > 0 && inputHistory[inputHistory.length - 1] === trimmed) return;
  inputHistory.push(trimmed);
  if (inputHistory.length > MAX_HISTORY_SIZE) {
    inputHistory.shift();
  }
  historyIndex = inputHistory.length; // Reset to "new input" position
}

/** Get the previous history entry (older). Returns the entry or null if at the beginning. */
function historyPrev(): string | null {
  if (inputHistory.length === 0) return null;
  if (historyIndex <= 0) return null;
  historyIndex -= 1;
  return inputHistory[historyIndex];
}

/** Get the next history entry (newer). Returns the entry or null if at the end. */
function historyNext(): string | null {
  if (inputHistory.length === 0) return null;
  if (historyIndex >= inputHistory.length - 1) {
    historyIndex = inputHistory.length;
    return null; // Signal to clear input
  }
  historyIndex += 1;
  return inputHistory[historyIndex];
}

/** Reset history index to the "new input" position. */
function historyReset(): void {
  historyIndex = inputHistory.length;
}
// Confirmed via the `skills` CLI's own bundled agent registry (vercel-labs/skills,
// dist/cli.mjs): the "pi" agent target's global skills dir is ~/.pi/agent/skills,
// distinct from project-scoped ".pi/skills" (used by add_skill, agent-tools.ts) and
// distinct from other agents' global dirs (~/.claude/skills etc. are not pi-scoped).
const GLOBAL_SKILLS_DIR = join(homedir(), '.pi/agent/skills');

// ---------------------------------------------------------------------------
// Minimal standalone pi-tui screens (picker + text prompt). The full
// DashboardApp/ListOverlay machinery in tui.ts is built for a persistent,
// continuously-redrawing dashboard with overlays layered on top of it; this
// session only ever shows one linear screen at a time, so it drives its own
// throwaway TUI instance per screen instead of reusing that scaffolding.
// ---------------------------------------------------------------------------

class PickerScreen implements Component {
  private readonly list: SelectList;
  constructor(
    private readonly title: string,
    items: SelectItem[],
  ) {
    this.list = new SelectList(items, 12, {
      selectedPrefix: (t) => `> ${t}`,
      selectedText: (t) => `\x1b[1m${t}\x1b[0m`,
      description: (t) => `\x1b[2m${t}\x1b[0m`,
      scrollInfo: (t) => `\x1b[2m${t}\x1b[0m`,
      noMatch: (t) => `\x1b[2m${t}\x1b[0m`,
    });
  }
  get selectList(): SelectList {
    return this.list;
  }
  handleInput(data: string): void {
    this.list.handleInput(data);
  }
  invalidate(): void {
    this.list.invalidate();
  }
  render(width: number): string[] {
    return [dim(this.title), '', ...this.list.render(width)];
  }
}

/** Show a single-selection picker in its own throwaway TUI screen; resolves with the chosen value, or null on cancel (Ctrl+C/Esc). */
async function pickFromList(title: string, items: SelectItem[]): Promise<string | null> {
  const terminal = new ProcessTerminal();
  const tui = new TuiMainScreen(terminal);
  const screen = new PickerScreen(title, items);
  return new Promise((resolvePick) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      tui.stop();
      resolvePick(value);
    };
    screen.selectList.onSelect = (item) => finish(item.value);
    screen.selectList.onCancel = () => finish(null);
    tui.addChild(screen);
    tui.setFocus(screen);
    tui.start();
  });
}

const MULTISELECT_THEME = {
  selectedPrefix: (t: string) => `> ${t}`,
  selectedText: (t: string) => `\x1b[1m${t}\x1b[0m`,
  description: (t: string) => `\x1b[2m${t}\x1b[0m`,
  scrollInfo: (t: string) => `\x1b[2m${t}\x1b[0m`,
  noMatch: (t: string) => `\x1b[2m${t}\x1b[0m`,
};

/** Checkbox-style picker screen. SelectList has no public "replace items" method
 *  (its `items`/`filteredItems` fields are private, only set via the constructor
 *  or narrowed via setFilter), so toggling a checkbox rebuilds a fresh SelectList
 *  with updated `[x]`/`[ ]` label prefixes and restores the cursor position —
 *  cheap given these lists are small (installed/candidate skills, not thousands
 *  of items). Space toggles the highlighted item; Enter confirms the whole
 *  checked set; Escape/Ctrl+C cancels (same tui.select.cancel keys pickFromList
 *  already relies on). */
class MultiSelectScreen implements Component {
  private list: SelectList;
  private readonly checked = new Set<string>();
  onConfirm?: (values: Set<string>) => void;
  onCancel?: () => void;
  constructor(
    private readonly title: string,
    private readonly baseItems: SelectItem[],
  ) {
    this.list = this.buildList(0);
  }
  private buildList(selectedIndex: number): SelectList {
    const items = this.baseItems.map((item) => ({
      ...item,
      label: `${this.checked.has(item.value) ? '[x]' : '[ ]'} ${item.label}`,
    }));
    const list = new SelectList(items, 12, MULTISELECT_THEME);
    list.setSelectedIndex(selectedIndex);
    return list;
  }
  private toggleCurrent(): void {
    // buildList only prefixes `label`, not `value` — getSelectedItem()'s
    // `.value` is unchanged from baseItems, so it's usable directly as the
    // checked-set key without stripping anything back off.
    const current = this.list.getSelectedItem();
    if (!current) return;
    if (this.checked.has(current.value)) {
      this.checked.delete(current.value);
    } else {
      this.checked.add(current.value);
    }
    const selectedIndex = this.baseItems.findIndex((i) => i.value === current.value);
    this.list = this.buildList(selectedIndex);
  }
  handleInput(data: string): void {
    if (data === ' ') {
      this.toggleCurrent();
      return;
    }
    const kb = getKeybindings();
    if (kb.matches(data, 'tui.select.confirm')) {
      this.onConfirm?.(this.checked);
      return;
    }
    if (kb.matches(data, 'tui.select.cancel')) {
      this.onCancel?.();
      return;
    }
    this.list.handleInput(data);
  }
  invalidate(): void {
    this.list.invalidate();
  }
  render(width: number): string[] {
    return [dim(this.title), ...this.list.render(width)];
  }
}

/** Show a checkbox-style multi-selection picker; resolves with the set of
 *  checked values (possibly empty — declining all candidates is valid), or
 *  null on cancel (Ctrl+C/Esc). Space toggles, Enter confirms. */
async function pickMultiFromList(title: string, items: SelectItem[]): Promise<Set<string> | null> {
  const terminal = new ProcessTerminal();
  const tui = new TuiMainScreen(terminal);
  const fullTitle = `${title}\n(space: toggle, enter: confirm)`;
  const screen = new MultiSelectScreen(fullTitle, items);
  return new Promise((resolvePick) => {
    let settled = false;
    const finish = (value: Set<string> | null) => {
      if (settled) return;
      settled = true;
      tui.stop();
      resolvePick(value);
    };
    screen.onConfirm = (values) => finish(values);
    screen.onCancel = () => finish(null);
    tui.addChild(screen);
    tui.setFocus(screen);
    tui.start();
  });
}

class PromptScreen implements Component {
  private readonly input = new Input();
  constructor(
    private readonly title: string,
    defaultValue = '',
  ) {
    this.input.setValue(defaultValue);
    // setValue() leaves the cursor at 0 (its construction-time default),
    // clamped rather than moved — so a prefilled default (e.g. the cwd)
    // renders with the cursor at the start of the line. Send the
    // cursorLineEnd keybinding (ctrl+e, \x05) to place it at the end, same
    // as if the user had pressed End/ctrl+e themselves.
    this.input.handleInput('\x05');
    historyReset();
  }
  get inputComponent(): Input {
    return this.input;
  }
  handleInput(data: string): void {
    // Handle up/down arrow keys for history navigation
    // Up: \x1b[A or \x1bOA, Down: \x1b[B or \x1bOB
    if (data === '\x1b[A' || data === '\x1bOA') {
      const prev = historyPrev();
      if (prev !== null) {
        this.input.setValue(prev);
        this.input.handleInput('\x05'); // Move cursor to end
      }
      return;
    }
    if (data === '\x1b[B' || data === '\x1bOB') {
      const next = historyNext();
      if (next !== null) {
        this.input.setValue(next);
        this.input.handleInput('\x05'); // Move cursor to end
      } else {
        // At the end of history, clear the input for new entry
        this.input.setValue('');
      }
      return;
    }
    this.input.handleInput(data);
  }
  invalidate(): void {
    this.input.invalidate();
  }
  render(width: number): string[] {
    // Split on \n so a caller can pass a multi-line title (e.g. moving a long
    // clause to its own line) — each line must be a separate array element,
    // since the TUI renderer tracks one row per element for cursor repositioning.
    // No blank row between title and input (removed to place '>' directly under title).
    return [...this.title.split('\n').map(dim), ...this.input.render(width)];
  }
}

/**
 * Wraps an Input to draw a full-width separator above it, separating the pinned
 * bottom input row from the scrolling conversation. The supplied token-budget
 * progress fraction replaces leading '─' characters with '·', from left to right.
 * pi-tui ships no separator component, and the root Box is constructed with
 * paddingX 0, so children are handed the full terminal width — the separator is
 * drawn at exactly that width and cannot wrap onto a second line.
 *
 * `focused` is forwarded because the Input only emits its CURSOR_MARKER when
 * focused, and the TUI needs that marker to place the hardware cursor. The inner
 * Input still renders at the full width: the rule adds a line rather than
 * columns, so there is nothing to subtract.
 */
export class RuledInput implements Component, Focusable {
  constructor(private readonly input: Input, private readonly getProgress: () => number = () => 0) {
    historyReset();
  }
  get focused(): boolean {
    return this.input.focused;
  }
  set focused(value: boolean) {
    this.input.focused = value;
  }
  handleInput(data: string): void {
    // Handle up/down arrow keys for history navigation
    // Up: \x1b[A or \x1bOA, Down: \x1b[B or \x1bOB
    if (data === '\x1b[A' || data === '\x1bOA') {
      const prev = historyPrev();
      if (prev !== null) {
        this.input.setValue(prev);
        this.input.handleInput('\x05'); // Move cursor to end
      }
      return;
    }
    if (data === '\x1b[B' || data === '\x1bOB') {
      const next = historyNext();
      if (next !== null) {
        this.input.setValue(next);
        this.input.handleInput('\x05'); // Move cursor to end
      } else {
        // At the end of history, clear the input for new entry
        this.input.setValue('');
      }
      return;
    }
    this.input.handleInput(data);
  }
  invalidate(): void {
    this.input.invalidate();
  }
  render(width: number): string[] {
    // A non-positive width (pathologically narrow or zero-width terminal)
    // yields no rule at all: String.repeat would throw RangeError, and
    // dim('') would emit stray SGR bytes for an invisible line.
    const progress = width > 0 ? Math.max(0, Math.min(1, this.getProgress())) : 0;
    const dots = Math.ceil(progress * width);
    const rule = width > 0 ? dim(`${'·'.repeat(dots)}${'─'.repeat(width - dots)}`) : '';
    return [rule, ...this.input.render(width)];
  }
}

// Foreground colors for diff-like shell output, keyed by the line's leading
// character. '-' lines render green, '+' lines red (this session's convention,
// inverted from git's default); context lines stay dim like other shell
// output. Swap the two constants to flip.
const DIFF_REMOVED_FG = '\x1b[32m'; // lines starting with '-'
const DIFF_ADDED_FG = '\x1b[31m';   // lines starting with '+'
const DIFF_CONTEXT_DIM = '\x1b[2m'; // everything else, matching dimStyle
const DIFF_STYLE_RESET = '\x1b[0m';

/** True when shell output should get diff coloring: it contains at least one
 *  line starting with '+' and one starting with '-'. Any unified diff (git
 *  diff/show/log -p, diff -u) has both; ordinary command output — including
 *  --help listings, whose flags start with '-' — essentially never has bare
 *  '+' lines. */
export function looksLikeDiff(output: string): boolean {
  let hasAdditions = false;
  let hasRemovals = false;
  for (const line of output.split('\n')) {
    if (line.startsWith('+')) hasAdditions = true;
    else if (line.startsWith('-')) hasRemovals = true;
    if (hasAdditions && hasRemovals) return true;
  }
  return false;
}

/** Renders shell output that looksLikeDiff as literal text — never through
 *  Markdown, whose bullet parsing turns '+ '/'- ' lines into list items,
 *  normalizes both markers to the first one seen, and erases the add/remove
 *  distinction. Lines keep their exact characters (indentation included);
 *  '-' lines render in green, '+' lines in red, and every wrapped row keeps
 *  its line's color. */
export class DiffText implements Component {
  private readonly lines: string[];
  constructor(output: string) {
    this.lines = output.split('\n');
  }
  invalidate(): void {}
  render(width: number): string[] {
    if (width <= 0) return [];
    const rows: string[] = [];
    for (const line of this.lines) {
      const added = line.startsWith('+');
      const removed = !added && line.startsWith('-');
      const style = added ? DIFF_ADDED_FG : removed ? DIFF_REMOVED_FG : DIFF_CONTEXT_DIM;
      for (const chunk of wrapTextWithAnsi(line, width)) {
        rows.push(style + chunk + DIFF_STYLE_RESET);
      }
    }
    return rows;
  }
}

/** Transcript component for `!` shell output: diff-like output gets per-line
 *  foreground colors via DiffText so the +/- markers survive literally; other
 *  output keeps the Markdown path (prose, lists, and code in ordinary command
 *  output still render nicely). Callers always push the raw text — never the
 *  styled render — into shellOutputs, so the model sees unchanged content. */
function shellOutputComponent(output: string): Component {
  return looksLikeDiff(output)
    ? new DiffText(output)
    : new Markdown(output, 0, 1, currentTheme, dimStyle);
}

/** Show a single-line text prompt in its own throwaway TUI screen; resolves with the entered text (possibly ''), or null on cancel. */
async function promptText(title: string, defaultValue = ''): Promise<string | null> {
  const terminal = new ProcessTerminal();
  const tui = new TuiMainScreen(terminal);
  const screen = new PromptScreen(title, defaultValue);
  return new Promise((resolvePrompt) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      tui.stop();
      // Blank line after a submitted answer so whatever follows (status lines,
      // the agent's streamed reply, the next prompt) doesn't butt up against
      // the input line. Skipped on cancel (null), where the session is exiting
      // and the caller prints its own "Cancelled/exiting" notice anyway.
      if (value !== null) {
        console.log('');
        addToHistory(value);
      }
      resolvePrompt(value);
    };
    screen.inputComponent.onSubmit = (value) => finish(value);
    screen.inputComponent.onEscape = () => finish(null);
    tui.addChild(screen);
    tui.setFocus(screen);
    tui.start();
  });
}

// Persistent TUI state for the entire agent session
let persistentTui: TUI | null = null;
let persistentTerminal: ProcessTerminal | null = null;
let conversationArea: Box;
let statusBar: Box;
let proxyLogLine: Box;
let bottomInput: Input;
let currentAssistantMessage: Markdown | null = null;
let currentTaskMessage: Markdown | null = null;
let currentTaskText = '';
let isAgentRunning = false;
let nextTaskResolver: ((value: string | null) => void) | null = null;
let currentTheme: MarkdownTheme;
let dimStyle: DefaultTextStyle;
let errorStyle: DefaultTextStyle;

// Session-scoped counters read by updateStatusBar/buildStatusLine (module
// functions the TUI calls outside runAgentSession's scope) — runAgentSession
// assigns/resets these on entry; it must NOT declare locals of the same
// names, or the status bar reads stale copies and shows zeros forever.
let selected: Set<string> = new Set();
let skillsUsed = 0;
let toolsUsed = 0;
let resultsReceived = 0;
let toolsUsedNames: string[] = [];
let pendingToolNames: string[] = [];
let progressTick = 0;
let committedForTurn = false;
let runningAgent: SessionEngine | null = null;
let budgetHit = false;
let quitRequested = false;
let tokensUsed = 0;
let turnsUsed = 0;
let statusBudget: Budget = {};
let currentAssistantMessageContent = '';
// Input routing for mid-run submissions: false (default) queues a followUp —
// the message runs only after the agent would otherwise stop; true (toggled
// with ctrl-s) steers — the message is injected after the agent's current
// turn, inside the running task. Only meaningful while isAgentRunning; the
// badge in the prompt shows the active mode either way.
let steerMode = false;

/** Default theme for Markdown rendering */
function getDefaultTheme(): MarkdownTheme {
  const colors = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    italic: '\x1b[3m',
    underline: '\x1b[4m',
    strikethrough: '\x1b[9m',
    black: '\x1b[30m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    magenta: '\x1b[35m',
    cyan: '\x1b[36m',
    white: '\x1b[37m',
    gray: '\x1b[90m',
    bgBlack: '\x1b[40m',
    bgRed: '\x1b[41m',
    bgGreen: '\x1b[42m',
    bgYellow: '\x1b[43m',
    bgBlue: '\x1b[44m',
    bgMagenta: '\x1b[45m',
    bgCyan: '\x1b[46m',
    bgWhite: '\x1b[47m',
  };
  return {
    bold: (t: string) => `${colors.bold}${t}${colors.reset}`,
    italic: (t: string) => `${colors.italic}${t}${colors.reset}`,
    underline: (t: string) => `${colors.underline}${t}${colors.reset}`,
    strikethrough: (t: string) => `${colors.strikethrough}${t}${colors.reset}`,
    heading: (t: string) => `${colors.bold}${colors.cyan}${t}${colors.reset}`,
    code: (t: string) => `${colors.green}${t}${colors.reset}`,
    codeBlock: (t: string) => `${colors.gray}${t}${colors.reset}`,
    codeBlockBorder: (t: string) => `${colors.dim}${t}${colors.reset}`,
    codeBlockIndent: '  ',
    link: (t: string) => `${colors.blue}${colors.underline}${t}${colors.reset}`,
    linkUrl: (t: string) => `${colors.dim}${t}${colors.reset}`,
    quote: (t: string) => `${colors.cyan}${t}${colors.reset}`,
    quoteBorder: (t: string) => `${colors.cyan}${t}${colors.reset}`,
    listBullet: (t: string) => `${colors.cyan}${t}${colors.reset}`,
    hr: (t: string) => `${colors.dim}${t}${colors.reset}`,
    highlightCode: undefined,
  };
}

/** Initialize the persistent TUI with conversation area, status bar, and input */
async function startPersistentTui(): Promise<void> {
  currentTheme = getDefaultTheme();
  dimStyle = { color: (t: string) => `\x1b[2m${t}\x1b[0m` };
  errorStyle = { color: (t: string) => `\x1b[31m${t}\x1b[0m`, bold: true };

  persistentTerminal = new ProcessTerminal();
  persistentTui = new TuiMainScreen(persistentTerminal);

  // Conversation area (flex-grow)
  conversationArea = new Box(0, 1);

  // Proxy log line: a single row between the conversation area and the status bar.
  // No padding at all, so it renders zero rows until the first log arrives.
  proxyLogLine = new Box(0, 0);

  // Status bar at bottom (above the '─' rule) — shows tool calling status while agent runs
  statusBar = new Box(0, 0);

  // Bottom input
  bottomInput = new Input();
  bottomInput.onSubmit = handleInputSubmit;
  bottomInput.onEscape = () => {
    // Escape during idle = quit
    if (!isAgentRunning && nextTaskResolver) {
      nextTaskResolver(null);
    }
  };
  // Transient '!' prompt while the input starts with the shell prefix: wrap
  // handleInput — the choke point every keystroke reaches (RuledInput
  // delegates to it after history navigation) — and resync the prompt from
  // the value. pi-tui's Input has no change callback, so this is the one
  // place to observe it.
  const rawHandleInput = bottomInput.handleInput.bind(bottomInput);
  bottomInput.handleInput = (data: string) => {
    rawHandleInput(data);
    syncShellPrompt();
  };
  // The prompt already shows the shell indicator (`!`), so hide the value's own
  // leading `!` while idle or the line renders doubled ("! !ls"). The value
  // keeps its `!` — the task loops' `startsWith('!')` check and the history
  // entry both read it. Render is the only place the display is derived, so the
  // value+cursor are swapped around the call and restored immediately after.
  const rawRender = bottomInput.render.bind(bottomInput);
  bottomInput.render = (width: number) => {
    const input = bottomInput as unknown as { value: string; cursor: number };
    if (tuiSpinnerInterval !== null || !input.value.startsWith('!')) return rawRender(width);
    const { value, cursor } = input;
    input.value = value.slice(1);
    input.cursor = Math.max(0, cursor - 1);
    try {
      return rawRender(width);
    } finally {
      input.value = value;
      input.cursor = cursor;
    }
  };

  // Root container: conversationArea | proxyLogLine | statusBar | inputRow
  // statusBar sits just above the '─' rule (drawn by RuledInput wrapper)
  const root = new Box(0, 0);
  root.addChild(conversationArea);
  root.addChild(proxyLogLine);
  root.addChild(statusBar);
  // `bottomInput` stays the bare Input (onSubmit/setValue call sites below are
  // unchanged); the wrapper exists only to draw the '─' rule above it, so it is
  // what gets mounted and focused.
  const inputRow = new RuledInput(bottomInput, () => statusBudget.tokens ? tokensUsed / statusBudget.tokens : 0);
  root.addChild(inputRow);

  persistentTui.addChild(root);
  persistentTui.setFocus(inputRow);
  persistentTui.start();
  // Ctrl-s toggles steer/follow-up input mode. An input listener runs before
  // the focused component, so the Input never sees the key; ctrl+s is unbound
  // in pi-tui's default keymap, so nothing else loses it.
  persistentTui.addInputListener((data) => {
    if (!matchesKey(data, 'ctrl+s')) return undefined;
    toggleSteerMode();
    return { consume: true };
  });
  // Proxy log lines show in the single row directly above the status bar, newest
  // replacing the previous one (see captureConsoleOutput).
  captureConsoleOutput((line) => {
    setProxyLogRow(proxyLogLine, line);
  });

  // Initial render
  updateStatusBar();
  requestRender();
}

/** Stop the persistent TUI and restore terminal */
function stopPersistentTui(): void {
  // Console output goes back to the real stderr before teardown, so anything
  // logged while the TUI is being torn down is not swallowed.
  restoreConsoleOutput();
  // Teardown: clear the title (the caller already did too; idempotent).
  stopTuiSpinner(true);
  if (persistentTui) {
    persistentTui.stop();
    persistentTui = null;
  }
  if (persistentTerminal) {
    persistentTerminal = null;
  }
}

/** Request a re-render of the TUI */
function requestRender(): void {
  persistentTui?.requestRender();
}

/** Show `line` as the single row of `row`, replacing whatever it showed before.
 *  TruncatedText clips to one row (a long warning must not wrap onto a second
 *  row or push the '─' rule down), which is why the row is not a Markdown. */
export function setProxyLogRow(row: Box, line: string): void {
  row.clear();
  row.addChild(new TruncatedText(dim(line), 0, 0));
}

// Proxy logging while the persistent TUI owns the screen. src/server.ts routes
// every proxy log line to stderr (console.log/info/debug are aliased to
// console.error there, keeping stdout free for CLI payloads), and a raw stderr
// write lands on whichever row the TUI parked the cursor on — the '>' input row
// — so a proxy warning or error smears across the user's prompt. TUI=true
// resolves the same conflict by silencing the console outright; here the lines
// are wanted, so while the TUI is up each one is shown in a single dedicated row
// above the '─' rule (newest replaces the previous one) and the original methods
// are restored on teardown, leaving background/non-agent logging unaffected.
const CONSOLE_METHODS = ['log', 'info', 'debug', 'warn', 'error'] as const;
type ConsoleMethod = (...args: unknown[]) => void;
let savedConsoleMethods: Record<string, ConsoleMethod> | null = null;

/** Append console output to `append` (one call per line) instead of letting it
 *  reach raw stderr. No-op if output is already being captured. */
export function captureConsoleOutput(append: (line: string) => void): void {
  if (savedConsoleMethods) return;
  const sink = console as unknown as Record<string, ConsoleMethod>;
  const capture: ConsoleMethod = (...args) => {
    // util.format mirrors what the real console methods would have printed,
    // including inspected objects for non-string args. Multi-line messages (a
    // few of the proxy's startup notices are multi-line) are split and delivered
    // line by line, so a one-row display ends up showing the message's last line
    // rather than losing it inside a block.
    const lines = format(...args).split('\n').filter((line) => line.trim() !== '');
    if (lines.length === 0) return;
    for (const line of lines) append(line);
    requestRender();
  };
  // Every method is replaced, not just console.error: server.ts aliases
  // console.log/info/debug onto console.error's original function at startup, so
  // replacing console.error alone would leave the proxy logger's own channel
  // still writing straight to stderr.
  const saved: Record<string, ConsoleMethod> = {};
  for (const method of CONSOLE_METHODS) {
    saved[method] = sink[method];
    sink[method] = capture;
  }
  savedConsoleMethods = saved;
}

/** Restore the console methods captureConsoleOutput replaced. */
export function restoreConsoleOutput(): void {
  if (!savedConsoleMethods) return;
  const sink = console as unknown as Record<string, ConsoleMethod>;
  for (const method of CONSOLE_METHODS) {
    sink[method] = savedConsoleMethods[method];
  }
  savedConsoleMethods = null;
}

// TUI spinner interval for running status
let tuiSpinnerInterval: ReturnType<typeof setInterval> | null = null;
let spinnerTick = 0;
// Custom spinner frames: ·✢✶✳✻✽. None is Markdown-significant, so the same
// frames go to both consumers: the in-flight task line (a Markdown component)
// and the model-verification spinner (which writes straight to stdout).
export const SPINNER_CHARS = ['·', '✢', '✶', '✳', '✻', '✽'];

// Braille frames used for the input-area prompt while a task is running, so
// the '>' becomes a visibly rotating indicator. Kept separate from
// SPINNER_CHARS: the prompt is a plain string (not Markdown), so it can carry
// these frames even though the others are chosen to avoid Markdown-significant
// characters.
export const PROMPT_SPINNER_CHARS = ['⠇', '⠏', '⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧'];

// The terminal window title, set once at session start (see runAgentSession)
// and animated while a task runs. Module-level rather than a local of
// runAgentSession because runAgentTurn, which drives the spinner, is not
// nested inside it.
let sessionAgentLabel = 'π';
const IS_STDOUT_TTY = Boolean(process.stdout.isTTY);

function agentTitle(): string {
  return `Agent ${sessionAgentLabel} in proxy v3`;
}

/** Write the agent's window title with `glyph` in place of the π. Writes only
 *  on a TTY — when stdout is piped the OSC 0 escape would be logged as
 *  garbage. */
function writeAgentTitle(glyph: string): void {
  if (!IS_STDOUT_TTY) return;
  process.stdout.write(`\x1b]0;${sessionAgentLabel === 'π' ? agentTitle().replace('π', glyph) : agentTitle()}\x07`);
}

/** Hand the window title back to the shell default (empty OSC 0) */
function clearAgentTitle(): void {
  if (!IS_STDOUT_TTY) return;
  process.stdout.write('\x1b]0;\x07');
}

/** Which glyph the window title shows on a given spinner tick.
 *  π for 14 ticks, then cycles through o, u, n, each held for 3 ticks — a
 *  150ms blip flickers past unread, and a legible tab is the whole point of
 *  the dance.
 *  At 150ms/tick: π for ~2.1s, then o/u/n each for ~0.45s. 23-tick cycle = 3.45s. Ticks start at 1. */
export function agentTitleGlyph(tick: number): string {
  const remainder = (tick - 1) % 23;
  if (remainder < 14) return 'π';
  const afterPi = remainder - 14;
  const cycleGlyphs = ['o', 'u', 'n'];
  return cycleGlyphs[Math.floor(afterPi / cycleGlyphs.length)];
}

/** Compose the input-area prompt for the current mode and busy state: a ⚡
 *  badge prefixes it in steer mode, the busy braille frame replaces `>` while
 *  the spinner runs, and `>` gives way to `!` while the input starts with the
 *  shell-command prefix. One helper for the spinner tick and the settle path
 *  so the two can never drift apart. Exported for the unit tests. */
export function agentInputPrompt(steer: boolean, busyFrame: string | null, shell = false): string {
  return `${steer ? '⚡' : ''}${busyFrame ?? (shell ? '!' : '>')} `;
}

/** True while the bottom input starts with `!` — the prefix the task loops
 *  treat as a shell command. */
function inputHasShellPrefix(): boolean {
  return bottomInput ? bottomInput.getValue().startsWith('!') : false;
}

/** Resync the idle prompt after the input text changed: a leading `!` swaps
 *  the `>` indicator for `!` (and back when the prefix disappears). Called
 *  from the wrapped handleInput in startPersistentTui — the choke point every
 *  keystroke reaches — and after submissions, which clear the value without
 *  passing through handleInput. While the spinner runs the braille frame owns
 *  the prompt: `!` is not a shell prefix mid-run, so there is nothing to do. */
function syncShellPrompt(): void {
  if (!bottomInput || tuiSpinnerInterval !== null) return;
  setInputPrompt(agentInputPrompt(steerMode, null, inputHasShellPrefix()));
}

/** Toggle steer mode (bound to ctrl-s in startPersistentTui). Feedback goes to
 *  the transient proxy-log row rather than the transcript, and the input
 *  prompt badge shows the new mode. */
function toggleSteerMode(): void {
  steerMode = !steerMode;
  // While the spinner runs it owns the prompt text; idle, resync from the
  // current input (a leading '!' shows the shell indicator instead of '>').
  setInputPrompt(tuiSpinnerInterval !== null
    ? agentInputPrompt(steerMode, PROMPT_SPINNER_CHARS[spinnerTick % PROMPT_SPINNER_CHARS.length])
    : agentInputPrompt(steerMode, null, inputHasShellPrefix()));
  setProxyLogRow(proxyLogLine, steerMode
    ? `[${sessionAgentLabel}] steer mode on — input joins the running turn after its current step (ctrl-s back to follow-up)`
    : `[${sessionAgentLabel}] follow-up mode — input waits for the agent to finish before running`);
  requestRender();
}

/** Set the prompt indicator shown before the input text. pi-tui's Input exposes
 *  its prompt only at construction (`private readonly prompt`), but the running
 *  indicator swaps it on every spinner tick, so the field is poked directly —
 *  the one place that reaches past the type instead of a dozen call sites. */
function setInputPrompt(prompt: string): void {
  if (!bottomInput) return;
  (bottomInput as unknown as { prompt: string }).prompt = prompt;
  requestRender();
}

/** Start the TUI spinner interval when agent is running */
function startTuiSpinner(): void {
  if (tuiSpinnerInterval !== null) return;
  tuiSpinnerInterval = setInterval(() => {
    spinnerTick += 1;
    const frame = SPINNER_CHARS[spinnerTick % SPINNER_CHARS.length];
    // The in-flight task's line animates its leading `>` through the spinner
    // frames, so the transcript itself shows which task is still running.
    if (currentTaskMessage) {
      currentTaskMessage.setText(`${frame} ${currentTaskText}`);
      requestRender();
    }
    // Also animate the input prompt to show agent is busy
    setInputPrompt(agentInputPrompt(steerMode, PROMPT_SPINNER_CHARS[spinnerTick % PROMPT_SPINNER_CHARS.length]));
    // Also run the title's π through the o/u/n dance so the window tab itself
    // shows that the agent is busy — the transcript may be scrolled off screen.
    writeAgentTitle(agentTitleGlyph(spinnerTick));
  }, 150);
}

/** Stop the TUI spinner interval. `clear` hands the title back to the shell
 *  (session teardown); otherwise π is restored for the next turn. */
function stopTuiSpinner(clear = false): void {
  if (tuiSpinnerInterval !== null) {
    clearInterval(tuiSpinnerInterval);
    tuiSpinnerInterval = null;
  }
  spinnerTick = 0;
  setInputPrompt(agentInputPrompt(steerMode, null, inputHasShellPrefix()));
  if (clear) {
    clearAgentTitle();
  } else {
    writeAgentTitle('π');
  }
}

/** Build the shared `(π runs …)` status line: skill/tool tallies, compact
 *  token/turn usage against the selected budget, the de-duped tool-name list,
 *  and animated dots while a tool is in flight. Rendered by the TUI status bar
 *  (updateStatusBar) and, when no TUI owns the screen, the raw process-log line
 *  in runAgentSession — one function so the two renderers can never drift apart
 *  (they once did, and the status bar showed stale zeros while the process log
 *  showed live counts). */
function buildStatusLine(): string {
  const skillsList = selected.size > 0 ? `(${[...selected].join(',')})` : '';
  // De-duped union of completed tool calls plus any still in flight, so
  // a long-running tool stays visible at the tail of the list rather
  // than vanishing between start and end.
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const name of [...toolsUsedNames, ...pendingToolNames]) {
    if (!seen.has(name)) { seen.add(name); ordered.push(name); }
  }
  const toolsList = ordered.length > 0 ? `(${ordered.join(',')})` : '';
  // Only animate dots while at least one tool is in flight; idle turns
  // show a stable suffix so the line doesn't keep flickering for no
  // reason between the agent's text deltas.
  const dots = pendingToolNames.length > 0 ? ` ${'·'.repeat(progressTick + 1)}` : '';
  const parts = [skillsList, toolsList].filter((p) => p !== '').join(' | ');
  const suffix = parts !== '' ? ` ${parts}` : '';
  const usage = formatStatusUsage(tokensUsed, turnsUsed, statusBudget);
  const usageSuffix = usage ? ` | ${usage}` : '';
  return dim(`(${sessionAgentLabel} runs ${skillsUsed} skills, ${toolsUsed} tools, ${resultsReceived} results`
    + `${usageSuffix})${suffix}${dots}`);
}

/** Update the status bar with current stats */
function updateStatusBar(): void {
  if (!statusBar) return;
  const line = buildStatusLine();

  // Create a temporary Markdown component for the status bar
  statusBar.clear();
  const statusMarkdown = new Markdown(line, 0, 0, currentTheme, { color: dim });
  statusBar.addChild(statusMarkdown);
  requestRender();
}

/** Handle input submission from the bottom input */
function handleInputSubmit(value: string): void {
  bottomInput.setValue('');
  // The submitted value may have carried the '!' shell prefix; with the input
  // now empty the prompt returns to '>'. Done here rather than only in the
  // keystroke wrapper so any submit path resets the indicator.
  syncShellPrompt();

  // Add to history (skip quit commands, empty strings, and command outputs)
  addToHistory(value);

  // Quit commands end the session from either state. Intercepted before
  // followUp() so `/q` is never handed to the model as a prompt. Mid-run
  // this aborts the agent the same way budget enforcement does; idle it
  // unblocks the pending next-task wait.
  if (QUIT_COMMANDS.has(value.trim().toLowerCase())) {
    quitRequested = true;
    const quitMsg = new Markdown(dim(`[${sessionAgentLabel} quit] exiting agent loop`), 1, 1, currentTheme, dimStyle);
    conversationArea.addChild(quitMsg);
    requestRender();
    if (isAgentRunning) {
      runningAgent?.abort();
    } else {
      nextTaskResolver?.(null);
    }
    return;
  }

  if (isAgentRunning) {
    // Mid-run: steer mode injects after the agent's current turn, inside the
    // running task; follow-up mode (the default) waits until the agent would
    // otherwise stop. Both are plain user messages to the model.
    const message = value;
    if (steerMode) {
      runningAgent?.steer(message);
    } else {
      runningAgent?.followUp(message);
    }
    // Visual feedback: add as user message immediately, badged like the prompt
    const userMsg = new Markdown(`${steerMode ? '⚡' : '>'} ${value}`, 0, 1, currentTheme, dimStyle);
    conversationArea.addChild(userMsg);
    requestRender();
  } else {
    // Idle: resolve the next task promise
    nextTaskResolver?.(value);
  }
}

/**
 * Run a single agent turn with the given task.
 *
 * `taskLabel` is what the transcript line shows — the user's own words. It
 * defaults to `task`, but callers that prepend shell output to the prompt
 * payload pass the bare input instead: that output is already echoed in the
 * transcript where it ran, and the spinner and the settled `>` marker belong on
 * the user message rather than on the first line of a command output.
 */
async function runAgentTurn(task: string, taskLabel: string = task): Promise<void> {
  isAgentRunning = true;
  committedForTurn = false;

  // Add the task to the conversation. Its leading `>` is replaced by the
  // spinner frames while the task runs, then restored once it settles.
  currentTaskText = taskLabel;
  currentTaskMessage = new Markdown(`${SPINNER_CHARS[0]} ${taskLabel}`, 0, 1, currentTheme, dimStyle);
  conversationArea.addChild(currentTaskMessage);
  startTuiSpinner();
  updateStatusBar();
  requestRender();

  let engineError: string | undefined;
  const unsubscribe = runningAgent!.subscribe((event) => {
    if (event.type === 'agent_end') engineError = event.error;
  });
  try {
    await runningAgent!.prompt(task);
    while (!budgetHit && !quitRequested && runningAgent!.hasQueuedMessages()) {
      await runningAgent!.continue();
    }
    if (engineError) throw new Error(engineError);
  } catch (err) {
    // A quit aborts the in-flight request on purpose, so that rejection is not
    // an error to report — the `[π quit]` line already says why the turn ended.
    if (!quitRequested) {
      const errMsg = new Markdown(`[error] ${(err as Error).message}`, 1, 1, currentTheme, errorStyle);
      conversationArea.addChild(errMsg);
      requestRender();
    }
  } finally {
    unsubscribe();
    isAgentRunning = false;
    stopTuiSpinner();
    // Task settled: put the static `>` prefix back on its line.
    if (currentTaskMessage) {
      currentTaskMessage.setText(`> ${currentTaskText}`);
      requestRender();
    }
    currentTaskMessage = null;
    currentTaskText = '';
    currentAssistantMessage = null;
  }
}

// ---------------------------------------------------------------------------
// Working directory
// ---------------------------------------------------------------------------

async function isWritable(dir: string): Promise<boolean> {
  try {
    await access(dir, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the user-chosen working directory, creating it if needed and falling back to /tmp when unwritable. Returns the final dir plus a note if a fallback happened. */
export async function resolveWorkDir(input: string): Promise<{ dir: string; fallbackNotice: string | null }> {
  const requested = resolve(input.trim() || process.cwd());
  try {
    await mkdir(requested, { recursive: true });
  } catch {
    // fall through to writability check / fallback below
  }
  if (await isWritable(requested)) {
    return { dir: requested, fallbackNotice: null };
  }
  const fallback = join(tmpdir(), `task-${randomUUID().slice(0, 8)}`);
  await mkdir(fallback, { recursive: true });
  return {
    dir: fallback,
    fallbackNotice: `"${requested}" is not writable — using "${fallback}" instead.`,
  };
}

export async function loadProjectInstructions(workDir: string): Promise<string> {
  for (const filename of SYSTEM_PROMPT_FILENAMES) {
    try {
      const content = await readFile(join(workDir, filename), 'utf-8');
      if (content.trim()) return content;
    } catch {
      // not found / unreadable — try next filename
    }
  }
  return '';
}

export async function loadSystemPrompt(workDir: string): Promise<string> {
  return await loadProjectInstructions(workDir) || DEFAULT_SYSTEM_PROMPT;
}

// The `skills` CLI's own lock file, recording where each skill installed
// globally for *any* agent (via `skills add -g`) came from — confirmed fixed
// path by reading the CLI's own source (dist/cli.mjs: join(homedir(),
// '.agents', '.skill-lock.json')). Reading it directly avoids depending on
// `npx skills list -g`'s human-oriented (non-JSON, ANSI-colored) output as a
// parse target.
const SKILL_LOCK_PATH = join(homedir(), '.agents/.skill-lock.json');

interface SkillLockEntry {
  source: string;
}
interface SkillLockFile {
  skills?: Record<string, SkillLockEntry>;
}

/** A skill the user can choose to load for this session. Pi-scoped candidates
 *  (`skill` set) are already loadable as-is. Other-agent candidates
 *  (`installSource` set) need `skills add <installSource> --agent pi` run
 *  first — see loadSelectedSkills. */
interface SkillCandidate {
  item: SelectItem;
  skill?: Skill;
  installSource?: string;
}

/** Reads the skills-CLI lock file for skills installed globally for *other*
 *  agents (e.g. Claude Code, Codex) that aren't yet installed for `pi`.
 *  `alreadyKnownNames` (the pi-scoped candidates) are excluded so an already-pi
 *  skill doesn't also show up as an "other agent" candidate. Missing/unparseable
 *  lock file yields zero candidates — same "not a failure" posture as loadSkills
 *  skipping missing directories (a machine that never ran `skills add -g` for
 *  any agent is normal, not an error). `lockPath` is parameterized (default
 *  SKILL_LOCK_PATH) so this is testable without touching the real
 *  ~/.agents/.skill-lock.json. */
async function gatherOtherAgentCandidates(alreadyKnownNames: Set<string>, lockPath: string = SKILL_LOCK_PATH): Promise<SkillCandidate[]> {
  let raw: string;
  try {
    raw = await readFile(lockPath, 'utf-8');
  } catch {
    return [];
  }
  let lock: SkillLockFile;
  try {
    lock = JSON.parse(raw);
  } catch {
    console.log(dim(`[skills] failed to parse ${lockPath} — skipping other-agent candidates.`));
    return [];
  }
  const candidates: SkillCandidate[] = [];
  for (const [name, entry] of Object.entries(lock.skills ?? {})) {
    if (alreadyKnownNames.has(name) || !entry.source) continue;
    candidates.push({
      item: { value: name, label: name, description: `needs install — ${entry.source}` },
      installSource: entry.source,
    });
  }
  return candidates;
}

/** Gathers every skill the user could load for this session: skills already
 *  installed for `pi` (globally at ~/.pi/agent/skills, or project-scoped at
 *  <workDir>/.pi/skills) plus skills installed globally for other agents (via
 *  the shared skills-CLI lock file). Returns [] when nothing is found anywhere
 *  — a fresh machine with no skills installed for any agent, which is normal
 *  and not an error. `globalSkillsDir`/`lockPath` are parameterized (defaults
 *  GLOBAL_SKILLS_DIR/SKILL_LOCK_PATH) so this is testable without touching the
 *  real ~/.pi/agent/skills or ~/.agents/.skill-lock.json. */
export async function gatherSkillCandidates(
  workDir: string,
  globalSkillsDir: string = GLOBAL_SKILLS_DIR,
  lockPath: string = SKILL_LOCK_PATH,
): Promise<SkillCandidate[]> {
  // @earendil-works/pi-agent-core's loadSkills() walks directories via
  // NodeExecutionEnv, which resolves paths with node:path (backslashes on
  // win32), then hands them to its internal relativeEnvPath() — that function
  // does naive "/"-string slicing instead of path.relative(), so on win32 it
  // never strips the root prefix and passes a raw absolute Windows path into
  // the `ignore` package, which throws `RangeError: path should be a
  // path.relative()d string`. This reproduces on any real skill directory,
  // not just edge cases, so pi-scoped skill loading is disabled on win32
  // until upstream fixes it (lock-file-based other-agent candidates below
  // don't go through loadSkills(), so they're unaffected and stay enabled).
  // Tracked upstream against pi-agent-core.
  let piScoped: SkillCandidate[] = [];
  if (process.platform === 'win32') {
    console.log(dim('[skills] pi-scoped skill loading disabled on win32 (upstream pi-agent-core bug: relativeEnvPath mishandles backslash paths) — see agent-session.ts gatherSkillCandidates.'));
  } else {
    const env = new NodeExecutionEnv({ cwd: workDir });
    const projectSkillsDir = join(workDir, '.pi/skills');
    const { skills, diagnostics } = await loadSkills(env, [projectSkillsDir, globalSkillsDir], BACKGROUND_CONTEXT);
    for (const diag of diagnostics) {
      console.log(dim(`[skills] ${diag.code}: ${diag.message} (${diag.path})`));
    }
    piScoped = skills.map((skill) => ({
      item: { value: skill.name, label: skill.name, description: 'pi' },
      skill,
    }));
  }
  const otherAgent = await gatherOtherAgentCandidates(new Set(piScoped.map((c) => c.item.value)), lockPath);
  return [...piScoped, ...otherAgent];
}

/** Installs (for other-agent candidates) and formats the user-selected skills,
 *  returning the block to append to the system prompt (or '' if none were
 *  selected). Installing reuses the exact `skills add` invocation agent-tools.ts's
 *  add_skill tool already uses, so a candidate selected here behaves identically
 *  to one added mid-session. */
export async function loadSelectedSkills(workDir: string, candidates: SkillCandidate[], selected: Set<string>): Promise<string> {
  const env = new NodeExecutionEnv({ cwd: workDir });
  const formatted: string[] = [];
  const loadedNames: string[] = [];
  for (const candidate of candidates) {
    if (!selected.has(candidate.item.value)) continue;
    if (candidate.skill) {
      formatted.push(formatSkillInvocation(candidate.skill));
      loadedNames.push(candidate.skill.name);
      continue;
    }
    if (!candidate.installSource) continue;
    const name = candidate.item.value;
    console.log(dim(`[skills] installing "${name}" from "${candidate.installSource}" for pi...`));
    await new Promise<void>((resolvePromise, rejectPromise) => {
      execFile(
        'npx',
        ['skills', 'add', candidate.installSource!, '--skill', name, '--agent', 'pi', '-y', '-p'],
        { cwd: workDir, timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
        (error) => (error ? rejectPromise(error) : resolvePromise()),
      );
    });
    const skillsDir = join(workDir, '.pi/skills');
    const { skills, diagnostics } = await loadSkills(env, skillsDir, BACKGROUND_CONTEXT);
    const installed = skills.find((s) => s.name === name);
    if (!installed) {
      const diagText = diagnostics.map((d) => `${d.code}: ${d.message} (${d.path})`).join('; ');
      throw new Error(`"skills add" reported success but skill "${name}" was not found under ${skillsDir}.${diagText ? ` Diagnostics: ${diagText}` : ''}`);
    }
    formatted.push(formatSkillInvocation(installed));
    loadedNames.push(installed.name);
  }
  if (loadedNames.length === 0) return '';
  return formatted.join('\n\n');
}

export const SKILLS_CLI_PROBE_ARGS = ['--no-install', '--offline', '--', 'skills', '--version'] as const;

export interface ProbeSkillsCliOptions {
  signal?: AbortSignal;
  execFileFn?: typeof execFile;
}

/** Cheap offline availability probe for the `skills` CLI (vercel-labs/skills).
 *  Uses `--no-install --offline` so npm never fetches from the registry: in
 *  npm 7+, `--no-install` alone maps to `--yes=false` and still performs a
 *  registry manifest lookup before refusing to install (5–15s on cold cache /
 *  offline). Gates whether find_skill/add_skill are exposed at all — Rule 8:
 *  don't ship tools that are present but always fail. */
export function probeSkillsCli(workDir: string, options?: ProbeSkillsCliOptions): Promise<boolean> {
  if (options?.signal?.aborted) return Promise.resolve(false);
  const run = options?.execFileFn ?? execFile;
  return new Promise((resolvePromise) => {
    run(
      'npx',
      [...SKILLS_CLI_PROBE_ARGS],
      { cwd: workDir, timeout: 15_000, signal: options?.signal },
      (error) => {
        resolvePromise(!error);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Budget parsing
// ---------------------------------------------------------------------------

// A budget is one or both limits; the run stops at whichever is hit first.
// Explicit prompt input always sets exactly one (parseBudget below); the
// blank-input default (DEFAULT_BUDGET) sets both.
export type Budget = { tokens?: number; turns?: number };

const BUDGET_TOKEN_PATTERN = /^(\d+(?:\.\d+)?)([kKmMbBtT])$/;
const BUDGET_BARE_PATTERN = /^(\d+(?:\.\d+)?)$/;
// Bare numbers >= this threshold are parsed as a token limit; smaller bare
// numbers are parsed as a turn count. 1000 makes the heuristic stable for
// everyday turn counts (20/40/200) while letting "2000" / "10000" land
// naturally on the token side without needing a `k` suffix.
const BUDGET_BARE_TOKEN_THRESHOLD = 1000;
const TOKEN_MULTIPLIERS: Record<string, number> = {
  k: 1_000, m: 1_000_000, b: 1_000_000_000, t: 1_000_000_000_000,
};

// Applied when the Pi budget prompt is left blank OR submitted with its prefill
// unchanged (see startAgentSession). At a realistic ~30k tokens/turn the 100-
// turn cap is the limit that normally trips first (≈3m tokens), well inside
// the 50m token budget: the turn cap bounds a runaway loop, and the token
// budget is the outer bound for runs with unusually large turns.
export const DEFAULT_BUDGET: Budget = { tokens: 50_000_000, turns: 100 };

// Prefilled into the Pi budget prompt. Compared against the submitted value to
// detect "took the default", so it must stay in sync with DEFAULT_BUDGET.tokens.
export const BUDGET_PROMPT_DEFAULT = '50m';

export const FREEHAND_DEFAULT_BUDGET: Budget = { tokens: 20_000_000, turns: 30 };
export const FREEHAND_BUDGET_PROMPT_DEFAULT = '20m';

export const BUDGET_REACHED_RESPONSE = 'BUDGET reaches';

export function budgetAcknowledgementAction(value: string | null): 'exit' | 'reject' {
  if (value === null || value.trim() === '' || QUIT_COMMANDS.has(value.trim().toLowerCase())) return 'exit';
  return 'reject';
}

/** Parse a single positive number (with optional k/m/b/t suffix) as a
 *  token limit. Returns null if the input isn't a positive number. */
function parseBudgetTokenValue(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const suffixed = BUDGET_TOKEN_PATTERN.exec(trimmed);
  if (suffixed) {
    const [, numStr, suffix] = suffixed;
    const num = Number(numStr);
    if (!Number.isFinite(num) || num <= 0) return null;
    return Math.round(num * TOKEN_MULTIPLIERS[suffix.toLowerCase()]);
  }
  const bare = BUDGET_BARE_PATTERN.exec(trimmed);
  if (!bare) return null;
  const num = Number(bare[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num);
}

/** Parse a single positive number as a turn count (no suffix allowed, but
 *  any magnitude is fine — a "10 200" turn cap is a valid though unusual
 *  shape). Returns null if the input isn't a positive integer. */
function parseBudgetTurnValue(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bare = BUDGET_BARE_PATTERN.exec(trimmed);
  if (!bare) return null;
  const num = Number(bare[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num);
}

/** Parse a budget-prompt reply. Three shapes:
 *    one number with k/m/b/t suffix (case-insensitive) -> token limit
 *    one bare number >= 1000                            -> token limit
 *    one bare number <  1000                            -> turn count
 *    two whitespace-separated numbers                   -> first = tokens
 *                                                         (with optional suffix),
 *                                                         second = turns
 *  Anything else (non-numeric, zero, negative, more than two tokens) returns
 *  null. Not parseHumanTokenLimit: that parser requires a mandatory duration
 *  suffix (e.g. "50k 1h", for rate-limit windows) and can't parse a standalone
 *  value. */
export function parseBudget(raw: string): Budget | null {
  const parts = raw.trim().split(/\s+/);
  if (parts.length === 0 || parts.length > 2) return null;
  if (parts.length === 1) {
    const tokens = parseBudgetTokenValue(parts[0]);
    if (tokens === null) return null;
    if (parts[0].match(BUDGET_TOKEN_PATTERN)) return { tokens };
    // Bare number: small = turns, large (>= 1000) = tokens.
    if (tokens < BUDGET_BARE_TOKEN_THRESHOLD) return { turns: tokens };
    return { tokens };
  }
  // Two-number form: first slot is always tokens, second is always turns.
  const tokens = parseBudgetTokenValue(parts[0]);
  const turns = parseBudgetTurnValue(parts[1]);
  if (tokens === null || turns === null) return null;
  return { tokens, turns };
}

/** Abbreviate a token budget the way the budget prompt accepts it: thousands-
 *  separated below 1M ("500,000"), lowercase k/m/b/t suffix at or above
 *  ("50m") — matching BUDGET_PROMPT_DEFAULT's lowercase form. Not
 *  config-loader's formatTokenLimit, which abbreviates from 1K and uses
 *  uppercase units (the dashboard/TUI display convention). */
function formatTokenBudget(tokens: number): string {
  if (tokens >= 1_000_000_000_000) return `${(tokens / 1_000_000_000_000).toFixed(0)}t`;
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(0)}b`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(0)}m`;
  return tokens.toLocaleString();
}

/** Human-readable form for logging, e.g. "10 turns", "50m tokens", or "50m tokens / 10 turns" when both are set. */
export function formatBudget(budget: Budget): string {
  const parts: string[] = [];
  if (budget.tokens !== undefined) parts.push(`${formatTokenBudget(budget.tokens)} tokens`);
  if (budget.turns !== undefined) parts.push(`${budget.turns.toLocaleString()} turns`);
  return parts.join(' / ');
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000_000) return `${(tokens / 1_000_000_000_000).toFixed(1).replace(/\.0$/, '')}t`;
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}b`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}m`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(tokens);
}

export function formatStatusUsage(tokens: number, turns: number, budget: Budget): string {
  const parts: string[] = [];
  if (budget.tokens !== undefined) {
    parts.push(`${formatCompactTokens(tokens)}/${formatCompactTokens(budget.tokens)} tokens`);
  }
  if (budget.turns !== undefined) parts.push(`${turns}/${budget.turns} turns`);
  return parts.join(', ');
}

/** Per-task usage line, e.g. "usage: 1.9m tokens / 50m limit and 1 / 100 turns".
 *  A pair is omitted entirely when the budget leaves that dimension unbounded. */
export function formatUsage(tokensUsed: number, turnsUsed: number, budget: Budget): string {
  const parts: string[] = [];
  if (budget.tokens !== undefined) {
    parts.push(`${formatCompactTokens(tokensUsed)} tokens / ${formatTokenBudget(budget.tokens)} limit`);
  }
  if (budget.turns !== undefined) parts.push(`${turnsUsed} / ${budget.turns} turns`);
  return `usage: ${parts.join(' and ')}`;
}

// ---------------------------------------------------------------------------
// workDir file-change tracking (for the post-run "files changed" summary)
// ---------------------------------------------------------------------------

const SNAPSHOT_IGNORED_DIRS = new Set(['.git', 'node_modules']);

/** Recursively maps every file under `workDir` to its mtime (ms). Used to
 *  diff before/after a task run and report what the agent created/modified —
 *  works regardless of whether workDir is a git repo. Skips .git/node_modules
 *  (noisy, not "generated stuff" from the agent's own task). Missing/unreadable
 *  entries are skipped rather than failing the whole snapshot (best-effort
 *  summary, not a critical path). */
export async function snapshotWorkDir(workDir: string): Promise<Map<string, number>> {
  const files = new Map<string, number>();
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SNAPSHOT_IGNORED_DIRS.has(entry.name)) continue;
        await walk(join(dir, entry.name));
      } else if (entry.isFile()) {
        const fullPath = join(dir, entry.name);
        try {
          const st = await stat(fullPath);
          files.set(relative(workDir, fullPath), st.mtimeMs);
        } catch {
          // File removed/unreadable between readdir and stat — skip it.
        }
      }
    }
  }
  await walk(workDir);
  return files;
}

/** Diffs two snapshots into created/modified file lists, sorted for stable
 *  output. Deletions aren't reported — "generated stuff" is about what the
 *  agent produced, not what it removed. */
export function diffWorkDirSnapshots(before: Map<string, number>, after: Map<string, number>): { created: string[]; modified: string[] } {
  const created: string[] = [];
  const modified: string[] = [];
  for (const [path, mtime] of after) {
    const prevMtime = before.get(path);
    if (prevMtime === undefined) created.push(path);
    else if (prevMtime !== mtime) modified.push(path);
  }
  created.sort();
  modified.sort();
  return { created, modified };
}

// ---------------------------------------------------------------------------
// Provider wiring
// ---------------------------------------------------------------------------

export function buildSelfModel(
  alias: string,
  port: number,
  sessionId: string,
  api: ProxyApiType = 'anthropic-messages',
): Model<ProxyApiType> {
  return {
    ...buildProxyPiModel(alias, proxyBaseUrlForApi(port, api), api),
    headers: { 'x-agent-session-id': sessionId },
  };
}

/**
 * Order the model picker so the interesting aliases come first: composite
 * aliases (coordinator/fusion/fallback/share — the multi-target routing this
 * proxy exists to exercise), then schedule aliases, then the plain [models.*]
 * target models last. getConfiguredModelIds returns the opposite order
 * (targets first, aliases appended); it's shared with /v1/models, the TUI and
 * the dashboard, so this reordering is local to the picker rather than a
 * change to that shared function. Each group keeps its config order, and the
 * kind is shown as the item description so the grouping is visible, not just
 * implied by position — the kind only, not the composite mode
 * (coordinator/fusion/fallback/share), which is more detail than picking a
 * model calls for.
 */
export function buildModelPickerItems(aliases: string[], config: ProxyConfig): SelectItem[] {
  const composite: SelectItem[] = [];
  const schedule: SelectItem[] = [];
  const targets: SelectItem[] = [];
  for (const id of aliases) {
    if (config.composite?.[id]) {
      composite.push({ value: id, label: id, description: 'composite' });
    } else if (config.schedule?.[id]) {
      schedule.push({ value: id, label: id, description: 'schedule' });
    } else {
      targets.push({ value: id, label: id, description: 'target model' });
    }
  }
  return [...composite, ...schedule, ...targets];
}

async function writeAgentOutput(text: string): Promise<void> {
  await new Promise<void>((resolveWrite, rejectWrite) => {
    process.stdout.write(text, (error) => error ? rejectWrite(error) : resolveWrite());
  });
}

async function runHeadlessAgentTask(agent: SessionEngine, prompt: string, budget: Budget): Promise<void> {
  let hasText = false;
  let endsWithNewline = true;
  let turns = 0;
  let tokens = 0;
  let budgetReached = false;
  let agentError: string | undefined;

  const unsubscribe = agent.subscribe(async (event) => {
    if (event.type === 'text_delta') {
      const delta = event.delta;
      if (delta.trim()) hasText = true;
      endsWithNewline = delta.endsWith('\n');
      await writeAgentOutput(delta);
    }
    if (event.type === 'turn_end') {
      turns += 1;
      if (event.usage) {
        tokens += event.usage.input + event.usage.output + event.usage.cacheRead + event.usage.cacheWrite;
      }
      if ((budget.turns !== undefined && turns >= budget.turns) || (budget.tokens !== undefined && tokens >= budget.tokens)) {
        budgetReached = true;
        agent.abort();
      }
    }
    if (event.type === 'agent_end' && event.error) {
      agentError = event.error;
    }
  });

  try {
    await agent.prompt(prompt);
    if (budgetReached) throw new Error(`Agent stopped after reaching the budget (${formatUsage(tokens, turns, budget)}).`);
    if (agentError) throw new Error(agentError);
    if (!hasText) throw new Error('Agent completed without a text reply.');
  } finally {
    unsubscribe();
    if (!endsWithNewline) await writeAgentOutput('\n');
  }
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export async function startAgentSession(source: AgentSessionSource): Promise<void> {
  const { env, loadConfig, port } = source;

  // TRAJ=true/1: tee console.log/console.error to a flat trajectory log for
  // the lifetime of this session, restored in the top-level finally below.
  // Wrapping console here (rather than each of the ~25 call sites in this
  // file) mirrors the existing console.log override in server.ts's TUI=true
  // branch. ANSI color codes are stripped for the file (dim() is a
  // terminal-only concern); the console itself keeps its normal formatting.
  const trajectoryEnabled = isTrajectoryLoggingEnabled();
  const originalConsoleLog = console.log;
  const originalConsoleError = console.error;
  let trajectoryFd: number | null = null;
  let trajectoryLogPath: string | null = null;
  if (trajectoryEnabled) {
    trajectoryLogPath = buildTrajectoryLogPath();
    // 'ax' = O_APPEND|O_CREAT|O_EXCL — fails rather than writing if the path
    // already exists, so a pre-planted file/symlink is refused outright.
    // O_NOFOLLOW additionally refuses a symlink at the final component even in
    // the race between the name being chosen and opened. Mode 0600: the
    // transcript can contain file contents and task text, so it must not be
    // readable by other users where tmpdir is shared. Opened once and held for
    // the session instead of re-resolving the path on every appendFileSync
    // call, which is what made the old code follow a swapped-in symlink.
    trajectoryFd = openSync(trajectoryLogPath, fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW, 0o600);
    const writeLine = (prefix: string, args: unknown[]) => {
      const line = args.map((a) => (typeof a === 'string' ? stripAnsi(a) : String(a))).join(' ');
      // Blank lines are terminal-only spacing (see promptText) — same rationale
      // as stripping ANSI above, they carry no information in the log file.
      if (!line.trim()) return;
      writeSync(trajectoryFd!, `${new Date().toISOString()} ${prefix} ${line}\n`);
    };
    console.log = (...args: unknown[]) => {
      writeLine('[LOG]', args);
      originalConsoleLog(...args);
    };
    console.error = (...args: unknown[]) => {
      writeLine('[ERROR]', args);
      originalConsoleError(...args);
    };
    originalConsoleLog(dim(`[TRAJ] Recording session trajectory to ${trajectoryLogPath}`));
  }

  const probeAbort = new AbortController();
  try {
    await runAgentSession(source, probeAbort);
  } finally {
    probeAbort.abort();
    if (source.prompt !== undefined) clearAgentTitle();
    if (trajectoryEnabled) {
      console.log = originalConsoleLog;
      console.error = originalConsoleError;
      if (trajectoryFd !== null) closeSync(trajectoryFd);
    }
  }
}

/** The actual session flow, split out from startAgentSession so TRAJ's console
 *  patching and background probe abort (which must wrap every exit path,
 *  including early returns below) stay in one try/finally at the outer call
 *  site instead of being duplicated at each return. */
async function runAgentSession(source: AgentSessionSource, probeAbort: AbortController): Promise<void> {
  const { env, loadConfig, port } = source;
  const headless = source.model !== undefined || source.prompt !== undefined;
  if (headless && (!source.model?.trim() || !source.prompt?.trim())) {
    throw new Error('Non-TUI agent mode requires non-empty --model and --prompt values.');
  }
  const requestedEngine = source.engine ?? env.AGENT_ENGINE ?? 'pi';
  if (requestedEngine !== 'pi' && requestedEngine !== 'freehand') {
    throw new Error(`Unknown agent engine "${requestedEngine}". Expected pi or freehand.`);
  }
  const engineKind: AgentEngineKind = requestedEngine;
  if (source.endpoint !== undefined && engineKind === 'freehand' && source.endpoint !== 'openai-completions') {
    throw new Error(`Endpoint "${source.endpoint}" is not supported with engine "freehand" (FreeHand only supports openai-completions).`);
  }
  const defaultApi: AgentEndpointApi = source.endpoint ?? (engineKind === 'freehand' ? 'openai-completions' : 'anthropic-messages');
  sessionAgentLabel = engineKind === 'freehand' ? 'FreeHand' : 'π';
  const sessionId = randomUUID();

    // Label the terminal window with the agent's own identity so it's
  // distinguishable from the proxy's other TUI/TRAJ sessions running
  // elsewhere. Only writes on a TTY — when stdout is piped (e.g. logged to
  // a file) the OSC 0 escape would just appear as garbage. The proxy
  // server's main process keeps its own title; on agent exit the two
  // user-facing paths below ("bye!" and "Budget reached") reset to the
  // shell default via the empty OSC-0 sequence, since the agent's job
  // there is done. Early-return paths (no model picked, cancelled
  // prompt, missing API key) skip the restore on purpose — the process
  // is still the proxy server and there is nothing to hand back.
  if (IS_STDOUT_TTY) {
    process.stdout.write(`\x1b]0;${agentTitle()}\x07`);
  }

  // No OS-level sandbox: shell tools run child processes with this user's full
  // privileges. Only the path-confinement/denylist checks in agent-tools.ts and
  // freehand-tools.ts apply, and those are raw string/regex matching, not enforced
  // by the OS. Print this before any prompt (Rule 8: fail loud).
  console.log(`[WARN] No OS-level sandbox — ${engineKind === 'pi' ? 'bash/write_file' : 'bash'} run with this user's full privileges,`)
  console.log(dim('confined only by this session\'s own path/command checks (see README "Tool safety limits").'));

  const dirInputRaw = headless ? process.cwd() : await promptText('\nWorking directory (default: current dir):', process.cwd());
  if (dirInputRaw === null) {
    console.log(dim('Cancelled — exiting agent session.\nbye!'));
    return;
  }
  const dirInput = dirInputRaw || process.cwd();
  const { dir: workDir, fallbackNotice } = await resolveWorkDir(dirInput);
  if (fallbackNotice) {
    console.log(dim(fallbackNotice));
  }
  // Start probing the `skills` CLI as soon as workDir is known so it overlaps
  // with prompt/skill discovery, skill multi-select, config loading, and model
  // selection. Consumed only when constructing the Pi engine below.
  const skillsCliProbePromise: Promise<boolean> | null =
    engineKind === 'pi' ? probeSkillsCli(workDir, { signal: probeAbort.signal }) : null;
  const projectInstructions = engineKind === 'freehand' ? await loadProjectInstructions(workDir) : '';
  const baseSystemPrompt = engineKind === 'pi' ? await loadSystemPrompt(workDir) : '';
  if (!headless && engineKind === 'pi') console.log(dim('[proxy] checking global/project skills...'));
  const skillCandidates = headless || engineKind === 'freehand' ? [] : await gatherSkillCandidates(workDir);
  let startupSkills = '';
  // skillsUsed/selected are module-scope (updateStatusBar renders them in the
  // TUI status bar) — reset, don't redeclare. Redeclaring shadowed them and
  // the status bar showed zeros no matter what the run actually did.
  skillsUsed = 0;
  selected = new Set();
  if (skillCandidates.length > 0) {
    selected = (await pickMultiFromList(
      'Select skills to load for this task:',
      skillCandidates.map((c) => c.item),
    ))!;
    if (selected === null) {
      console.log(dim('Cancelled — exiting agent session.\nbye!'));
      return;
    }
    skillsUsed = selected.size;
    startupSkills = await loadSelectedSkills(workDir, skillCandidates, selected);
  }
  const systemPrompt = startupSkills ? `${baseSystemPrompt}\n\n${startupSkills}` : baseSystemPrompt;

  const config = await loadConfig();
  const aliases = getConfiguredModelIds(config);
  if (aliases.length === 0) {
    if (headless) throw new Error('No models configured in proxy_config.toml.');
    console.error('[proxy] No models configured in proxy_config.toml — nothing to select. Aborting agent session.');
    return;
  }

  // Resolve a key to authenticate the loopback model call. Without a key,
  // every verification attempt 401s from the proxy's own auth check
  // (src/index.ts) no matter which model is picked, which previously showed up
  // as an unexplained infinite "pick a different model" loop (Rule 8: fail loud
  // once, up front, instead of looping silently).
  //
  // The key must be resolved per selected alias, not once per session: outside
  // the free section (and config_key mode) the proxy forwards the caller's
  // credential upstream, so an alias whose upstream key differs from
  // [models.default].api_key only authenticates when its own configured key is
  // sent. This mirrors how the dashboard/TUI model tests build the call
  // (route.apiKey || defaultApiKey) — a static session key is why a model can
  // test green in the dashboard yet fail verification here.
  const devNoKey = env.DEV_NO_KEY === 'true' || env.DEV_NO_KEY === '1';
  const agentMode = env.AGENT === 'true' || env.AGENT === '1';
  const defaultAgentKey = agentMode || headless ? 'sk-hi-agent-launched-in-proxy-v3' : undefined;
  const defaultCategory = config.models?.default;
  const defaultApiKey = defaultCategory && !Array.isArray(defaultCategory) ? defaultCategory.api_key : undefined;
  // Composite aliases resolve per-target keys proxy-side, so like the
  // dashboard test they fall back to [models.default].api_key here.
  const routeApiKeyFor = (alias: string | null): string | undefined =>
    alias && !config.composite?.[alias] ? getModelRouteConfig(alias, config).apiKey : undefined;
  let activeAlias: string | null = null;
  const resolveClientApiKey = (): string | undefined =>
    env.PROXY_CLIENT_API_KEY || routeApiKeyFor(activeAlias) || defaultApiKey || defaultAgentKey;
  const hasAnyKey = !!(env.PROXY_CLIENT_API_KEY || defaultApiKey || defaultAgentKey
    || aliases.some((alias) => routeApiKeyFor(alias)));
  if (!hasAnyKey && !devNoKey) {
    const message = 'Cannot start an agent session: no client API key available to authenticate the loopback model call. Set PROXY_CLIENT_API_KEY, configure an api_key on the model or [models.default] in proxy_config.toml, or set DEV_NO_KEY=true.';
    if (headless) throw new Error(message);
    console.error(
      '[proxy] Cannot start an agent session: no client API key available to authenticate the loopback model call\n' +
        dim(' Set PROXY_CLIENT_API_KEY, configure an api_key on the model or\n') +
        dim(' [models.default] in proxy_config.toml, or set DEV_NO_KEY=true. Aborting agent session.'),
    );
    return;
  }

  // Proxy-request logging (e.g. "/v1/messages for ... to ..." and the
  // per-request upstream summary line, both logged at info) is very noisy
  // against the compact [tool]/streamed-text output this session already
  // prints below, and floods the terminal turn-over-turn — suppress it for
  // the remainder of the interactive session by lowering the shared env's
  // LOG_LEVEL (env is the same object every request handler reads its logger
  // from), restoring the original value on exit so background/non-agent
  // traffic logging is unaffected once the session ends. Done here, before
  // the verification call, so even the model-picker's verification round-trip
  // doesn't print the proxy's per-request info lines.
  const models = createModels();
  const provider = createProvider({
    id: PROXY_PROVIDER_ID,
    baseUrl: `http://127.0.0.1:${port}`,
    auth: {
      apiKey: hasAnyKey
        ? {
            name: 'model_proxy_v3 client key',
            resolve: async () => {
              const key = resolveClientApiKey();
              return key ? { auth: { apiKey: key } } : { auth: {} };
            },
          }
        : { name: 'model_proxy_v3 (DEV_NO_KEY)', resolve: async () => ({ auth: {} }) },
    },
    models: aliases.map((alias) => buildSelfModel(alias, port, sessionId, defaultApi)),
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

  let resolvedSkillsCliAvailable: boolean | null = null;
  const resolveSkillsCliAvailable = async (): Promise<boolean> => {
    if (resolvedSkillsCliAvailable !== null) return resolvedSkillsCliAvailable;
    if (!skillsCliProbePromise) {
      resolvedSkillsCliAvailable = false;
      return false;
    }
    resolvedSkillsCliAvailable = await skillsCliProbePromise;
    if (!resolvedSkillsCliAvailable) {
      console.log(dim('[WARN] "skills" CLI not found (npx --no-install --offline skills --version failed) — find_skill/add_skill tools disabled for this session.'));
      console.log(dim('       To enable them: run `npm install skills`, then verify with `npx skills find <query>`.'));
    }
    return resolvedSkillsCliAvailable;
  };

  const buildSessionEngine = async (alias: string, api: ProxyApiType): Promise<SessionEngine> => {
    if (engineKind === 'freehand') {
      return createFreehandSessionEngine({
        model: alias,
        baseUrl: proxyBaseUrlForApi(port, 'openai-completions'),
        sessionId,
        workDir,
        getApiKey: resolveClientApiKey,
        projectInstructions,
      });
    }
    const skillsCliAvailable = await resolveSkillsCliAvailable();
    const sessionModels = createModels();
    sessionModels.setProvider(provider);
    return createPiSessionEngine({
      systemPrompt,
      model: buildSelfModel(alias, port, sessionId, api),
      streamFn: sessionModels.streamSimple.bind(sessionModels),
      sessionId,
      workDir,
      skillsCliAvailable,
    });
  };

  // The verification round-trip only needs to prove the loopback call reaches
  // upstream and comes back non-empty — it is not a task. The candidate engine
  // carries the full system prompt and tool set, so an open-ended question
  // ("which model are you?") gets treated as real work and the model starts
  // exploring the working directory instead of answering, which is slow and
  // tells us nothing the picker didn't already. One terse tool-free line
  // keeps the round-trip short; the model's identity is already printed by
  // the picker line above. Shared by the display line and the call below so
  // the two can't drift.
  const VERIFY_PROMPT = 'Reply "ok". Do not use tools.';

  // -- Endpoint schema (API type) picker --
  // Chosen before the model so verification exercises the schema the task will
  // actually use. Skipped when --endpoint was explicitly specified on the CLI,
  // in headless mode, or under FreeHand (which only speaks openai-completions).
  let selectedApi: ProxyApiType = defaultApi;
  const apiChoice = source.endpoint !== undefined || headless || engineKind === 'freehand'
    ? null
    : await pickFromList(
        '\nSelect endpoint schema (default: Anthropic Messages):',
        [...AGENT_ENDPOINT_CHOICES],
      ) as ProxyApiType | null;
  if (apiChoice) {
    selectedApi = apiChoice;
  }
  if (!headless) console.log(dim(`[proxy] using endpoint schema: ${selectedApi}`));

  let selectedAlias: string | null = null;
  let agent: SessionEngine | null = null;

  // `--model` without `--prompt` in interactive `--agent` mode pre-answers the
  // model picker: the first attempt runs the given model directly (verified like
  // any picker choice), and only a failed verification falls back to the
  // interactive picker on the next iteration.
  let preselectedModel: string | undefined = headless ? undefined : source.defaultModel;

  while (!selectedAlias) {
    const choice = headless ? source.model! : (preselectedModel ?? await pickFromList(
      '\nSelect a model (Esc to cancel):',
      buildModelPickerItems(aliases, config),
    ));
    preselectedModel = undefined;
    if (!choice) {
      console.log(dim('No model selected — exiting agent session.\nbye!'));
      return;
    }
    if (!aliases.includes(choice)) {
      if (headless) throw new Error(`Model "${choice}" is not configured. Available: ${aliases.join(', ')}`);
      console.error(`[proxy] Model "${choice}" is not configured.`);
      continue;
    }
    activeAlias = choice;
    const candidate = await buildSessionEngine(choice, selectedApi);

    if (headless) {
      selectedAlias = choice;
      agent = candidate;
      break;
    }

    console.log(dim(`[proxy] checking proxy v3 and model `) + choice + dim(` with prompt "${VERIFY_PROMPT}"`));
    let replyText = '';
    let sawError = false;
    // Live progress for the verification round-trip, which can otherwise sit
    // for many seconds with no output at all. Follows printProcessLog's
    // convention further down: animate in place on a TTY, stay silent when
    // stdout is redirected (a line every 150ms would flood a log file). The
    // total elapsed is reported in the result line either way.
    const verifyStartedAt = Date.now();
    let verifyTick = 0;
    let verifyTimer: ReturnType<typeof setInterval> | null = IS_STDOUT_TTY
      ? setInterval(() => {
          verifyTick += 1;
          const secs = ((Date.now() - verifyStartedAt) / 1000).toFixed(1);
          process.stdout.write(`\r\x1b[K${dim(`${SPINNER_CHARS[verifyTick % SPINNER_CHARS.length]} checking… ${secs}s`)}`);
        }, 150)
      : null;
    // Idempotent, and called before any error output so the message is not
    // appended to the half-written progress line.
    const stopVerifyProgress = () => {
      if (verifyTimer !== null) { clearInterval(verifyTimer); verifyTimer = null; }
      if (IS_STDOUT_TTY) process.stdout.write('\r\x1b[K');
    };
    const unsubscribe = candidate.subscribe((event) => {
      if (event.type === 'text_delta') {
        replyText += event.delta;
      }
      if (event.type === 'agent_end' && event.error) {
        sawError = true;
        stopVerifyProgress();
        console.error(`[proxy] verifying failed: ${event.error}`);
      }
    });
    try {
      await candidate.prompt(VERIFY_PROMPT);
    } catch (err) {
      sawError = true;
      stopVerifyProgress();
      console.error(`[proxy] verifying failed: ${(err as Error).message}`);
    } finally {
      unsubscribe();
      stopVerifyProgress();
    }

    const elapsedSeconds = ((Date.now() - verifyStartedAt) / 1000).toFixed(1);
    if (sawError || !replyText.trim()) {
      if (!sawError) console.error(`[proxy] verifying failed: model returned an empty reply (${elapsedSeconds}s).`);
      console.log(dim('Pick a different model.'));
      continue;
    }

    console.log(dim(`[proxy] replied ${replyText.trim()} (${elapsedSeconds}s)`));
    selectedAlias = choice;
    agent = candidate;
  }

  if (!agent) return; // unreachable, satisfies TS narrowing

  // Create a clean engine after verification, retaining the same session ID.
  agent = await buildSessionEngine(selectedAlias, selectedApi);

  // -- Budget prompt --
  const defaultBudget = engineKind === 'freehand' ? FREEHAND_DEFAULT_BUDGET : DEFAULT_BUDGET;
  const budgetPromptDefault = engineKind === 'freehand' ? FREEHAND_BUDGET_PROMPT_DEFAULT : BUDGET_PROMPT_DEFAULT;
  let budget: Budget | null = headless ? defaultBudget : null;
  while (!budget) {
    const budgetPrompt = `\n[${sessionAgentLabel} budget] Set task budget `
      + '(e.g. 1000000 or 1m for tokens, e.g. 40 for turns), /quit or /exit to end.'
      + `\nOr leave blank as DEFAULT budget (${formatBudget(defaultBudget)}):`;
    const raw = await promptText(budgetPrompt, budgetPromptDefault);
    if (raw === null || QUIT_COMMANDS.has(raw.trim().toLowerCase())) {
      console.log(dim('No budget entered — exiting agent session.\nbye!'));
      return;
    }
    // Blank input and accepting the prefill unchanged both mean "the
    // default" — so both yield the selected engine's combined default. Without
    // this, submitting the prefill would run parseBudget(budgetPromptDefault)
    // = tokens-only and silently drop the turn cap, making the two ways of
    // taking the default behave in opposite ways (one nearly unbounded,
    // one capped).
    if (!raw.trim() || raw.trim().toLowerCase() === budgetPromptDefault) {
      budget = defaultBudget;
      break;
    }
    budget = parseBudget(raw);
    if (!budget) {
      console.error(`[${sessionAgentLabel} budget] Could not parse "${raw}" — enter a bare integer for turns (e.g. 20) or a k/m-suffixed value for tokens (e.g. 50k), or leave blank for the default.`);
    }
  }
  agent.setBudget?.(budget);
  statusBudget = budget;
  if (headless) {
    await runHeadlessAgentTask(agent, source.prompt!, budget);
    return;
  }
  console.log(dim(`[budget: ${formatBudget(budget)}]`));

  // Start persistent TUI for the interactive session
  startPersistentTui();

  // Proxy-request logging (e.g. "/v1/messages for ... to ..." and the
  // per-request upstream summary line, both logged at info) is very noisy
  // against the compact [tool]/streamed-text output this session already
  // prints below, and floods the terminal turn-over-turn — suppress it for
  // the remainder of the interactive session by lowering the shared env's
  // LOG_LEVEL (env is the same object every request handler reads its logger
  // from), restoring the original value on exit so background/non-agent
  // traffic logging is unaffected once the session ends.

  // -- Budget enforcement --
  // Both engines await turn_end subscribers before another model call, so
  // aborting there stops gracefully after the current turn. Usage accumulates
  // across follow-up tasks: the budget belongs to the whole session, not one task.
  // turnsUsed/tokensUsed/toolsUsed/resultsReceived are module-scope:
  // updateStatusBar (the TUI status bar) reads them on every tool event, so
  // this function assigns them — zeroed once in the init block below —
  // rather than declaring locals. Shadowing them left the status bar at
  // 0 forever. skillsUsed/selected are reset where the skill picker runs.
  //
  // toolsUsedNames: names of tools the agent has called so far (de-duped).
  // pendingToolNames: tools currently in-flight (start without matching end),
  // joined with toolsUsedNames so a long-running tool stays visible at the
  // tail of the list. Both render as `(a, b, c)` in the status line so the
  // user can see what's happening without scrolling the transcript.
  toolsUsedNames = [];
  pendingToolNames = [];
  // Print a process-log line in place by clearing the current row and
  // returning the cursor to column 0 — successive calls overwrite each
  // other so the terminal shows the latest totals on a single line, rather
  // than one line per tool/result event. `\x1b[K` also erases anything a
  // third-party logger (e.g. the proxy's own per-request lines) wrote on
  // the same row in between, so our next print is the only thing visible
  // on it. A final `\n` is emitted once the run settles (see end of task
  // loop) so the next prompt starts on its own row, not stranded on this
  // one. Progress chatter rather than agent output, so it goes to stderr,
  // where the proxy's own per-request lines land too — stdout carries only the
  // agent's reply (see the console redirect in src/server.ts). Falls back to a
  // plain console.log line when stderr isn't a TTY (e.g. piped to a file) — the
  // carriage return would just corrupt the log.
  const isTty = Boolean(process.stdout.isTTY);
  // The process-log line below is written to stderr, so its in-place
  // rendering is gated on stderr's TTY-ness — not stdout's. Writing it
  // into a piped stderr would just corrupt the log with carriage returns.
  const isStderrTty = Boolean(process.stderr.isTTY);
  // Ticks 0..2 every 400ms while the agent is running, so the trailing
  // dots on the status line animate `.` -> `..` -> `...` -> `.` and
  // visibly indicate progress during the whole turn (including LLM-only
  // steps with no tools, which can take several seconds for larger
  // models — without dots the line looks frozen between the user's input
  // and the first text delta). progressTick is module-scope so both
  // renderers of the line share it. The interval is started when a run
  // begins and cleared when it settles, so idle time between turns
  // doesn't burn a timer. Each tick drives whichever renderer is live:
  // the TUI status bar while the persistent TUI owns the screen, the
  // raw process-log line otherwise. Without a TTY stderr AND no TUI
  // there is nothing to animate, so no interval is created (a plain
  // progress line every 400ms would flood a piped log).
  let progressInterval: ReturnType<typeof setInterval> | null = null;
  const stopProgressInterval = () => {
    if (progressInterval !== null) {
      clearInterval(progressInterval);
      progressInterval = null;
    }
    progressTick = 0;
  };
  const startProgressInterval = () => {
    if (progressInterval !== null || (!isStderrTty && !persistentTui)) return;
    progressInterval = setInterval(() => {
      progressTick = (progressTick + 1) % 3;
      if (persistentTui) updateStatusBar();
      else printProcessLog();
    }, 400);
  };
  const printProcessLog = () => {
    // While the persistent TUI owns the screen its status bar (fed by
    // updateStatusBar) already renders this exact line above the '─' rule.
    // A raw stderr write would land on the '>' input row — the TUI parks
    // the cursor there (see captureConsoleOutput) — and blink against the
    // TUI's own redraws, so it must not be written at all here.
    if (persistentTui) return;
    const line = buildStatusLine();
    if (isStderrTty) {
      process.stderr.write(`\r\x1b[K${line}`);
    } else {
      console.log(line);
    }
  };
  const commitProcessLog = () => {
    if (isTty) process.stdout.write('\n');
  };
  // Note: committedForTurn, budgetHit, quitRequested, runningAgent, tokensUsed, turnsUsed,
  // toolsUsed, resultsReceived, toolsUsedNames, pendingToolNames, progressTick,
  // selected, skillsUsed are defined at module scope and initialized here.
  // budget stays local to runAgentSession — every use of it is in this function:
  committedForTurn = false;
  budgetHit = false;
  quitRequested = false;
  runningAgent = agent;
  tokensUsed = 0;
  turnsUsed = 0;
  toolsUsed = 0;
  resultsReceived = 0;
  toolsUsedNames = [];
  pendingToolNames = [];
  progressTick = 0;

  const unsubscribeBudget = runningAgent.subscribe((event) => {
    if (event.type === 'text_delta') {
      // First text delta after the process log: create/update the assistant message component.
      // No defaultTextStyle: the model's reply is the one thing in the transcript
      // that should read at normal brightness, so it stays in the terminal's
      // default foreground rather than the faint dimStyle used for chrome.
      if (!committedForTurn) {
        currentAssistantMessage = new Markdown('', 0, 0, currentTheme);
        conversationArea.addChild(currentAssistantMessage);
        currentAssistantMessageContent = '';
        committedForTurn = true;
        requestRender();
      }
      // Append delta to the current assistant message
      if (currentAssistantMessage) {
        // Track content separately since Markdown doesn't expose it
        currentAssistantMessageContent += event.delta;
        // trimStart on the display copy only, so the accumulator keeps raw deltas.
        // A reply opening with 4+ spaces would be parsed as a Markdown indented
        // code block, and leading blank lines render as blank rows.
        currentAssistantMessage.setText(currentAssistantMessageContent.trimStart());
        requestRender();
      }
    }
    if (event.type === 'tool_execution_start') {
      toolsUsed += 1;
      if (!toolsUsedNames.includes(event.toolName)) toolsUsedNames.push(event.toolName);
      pendingToolNames.push(event.toolName);
      startProgressInterval();
      updateStatusBar();
    }
    if (event.type === 'tool_execution_end') {
      resultsReceived += 1;
      // Remove one matching pending entry — if the same tool name ran in
      // parallel, each end should pop one start, not the first match only.
      const idx = pendingToolNames.indexOf(event.toolName);
      if (idx !== -1) pendingToolNames.splice(idx, 1);
      if (pendingToolNames.length === 0) {
        progressTick = 0;
        stopProgressInterval();
      }
      updateStatusBar();
    }
    if (event.type === 'turn_end') {
      turnsUsed += 1;
      if (event.usage) {
        tokensUsed += event.usage.input + event.usage.output + event.usage.cacheRead + event.usage.cacheWrite;
      }
      const exceeded =
        (budget!.turns !== undefined && turnsUsed >= budget!.turns) ||
        (budget!.tokens !== undefined && tokensUsed >= budget!.tokens);
      if (exceeded) {
        budgetHit = true;
        runningAgent?.abort();
      }
      // Mark assistant message as complete
      committedForTurn = false;
      currentAssistantMessage = null;
      currentAssistantMessageContent = '';
      updateStatusBar();
    }
  });

  try {
    // -- Task loop (persistent TUI): run a task, summarize what changed, wait for next task via nextTaskResolver --
    // The bottom input row is pinned; user types there. When agent is running,
    // input goes to followUp(). When idle, input resolves nextTaskResolver.
    // Blank input or /q, /quit, /exit end the session early, without waiting for budget.
    // Input starting with '!' runs as a shell command in workDir — accumulate outputs
    // Only when user enters a non-! prompt, concat all shell outputs + input as task

    // Get first task via the nextTaskResolver promise
    let task: string | null = await new Promise<string | null>((resolve) => {
      nextTaskResolver = resolve;
    });

    let shellOutputs: string[] = [];
    // What the task line displays: the user's own words. Set only when shell
    // output gets prepended to the prompt payload below, so the spinner and the
    // settled `>` land on the user message instead of on a command output.
    let taskLabel = '';
    while (task !== null && task.startsWith('!')) {
      const cmd = task.slice(1).trim();
      if (!cmd) {
        task = await new Promise<string | null>((resolve) => {
          nextTaskResolver = resolve;
        });
        continue;
      }
      // Show shell command in conversation
      const shellMsg = new Markdown(dim(`[${sessionAgentLabel} shell] running: ${cmd}`), 0, 1, currentTheme, dimStyle);
      conversationArea.addChild(shellMsg);
      requestRender();
      try {
        const result = await runShellCommand(cmd, workDir);
        // Trimmed once, at the source: Markdown parses 4+ leading spaces as an
        // indented code block, so output that starts indented would otherwise
        // render inside ``` fences, and leading blank lines render as blank rows.
        const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
        const exitMsg = new Markdown(dim(`[${sessionAgentLabel} shell] exit code: ${result.code}`), 0, 1, currentTheme, dimStyle);
        conversationArea.addChild(exitMsg);
        if (output) {
          conversationArea.addChild(shellOutputComponent(output));
          shellOutputs.push(output);
        }
        requestRender();
        // Continue prompting for more ! commands or a real task
        task = await new Promise<string | null>((resolve) => {
          nextTaskResolver = resolve;
        });
      } catch (err) {
        const errMsg = new Markdown(dim(`[${sessionAgentLabel} shell] error: ${(err as Error).message}`), 0, 1, currentTheme, errorStyle);
        conversationArea.addChild(errMsg);
        requestRender();
        task = await new Promise<string | null>((resolve) => {
          nextTaskResolver = resolve;
        });
      }
    }
    // If we accumulated shell outputs and user entered a real task, combine them
    if (shellOutputs.length > 0 && task && task.trim() && !task.startsWith('!')) {
      taskLabel = task;
      task = shellOutputs.join('\n\n') + '\n\n' + task;
    } else if (shellOutputs.length > 0 && (!task || !task.trim())) {
      // User entered nothing after shell commands: skip turn
      const skipMsg = new Markdown(dim(`[${sessionAgentLabel} shell] no task input — skipping turn`), 1, 1, currentTheme, dimStyle);
      conversationArea.addChild(skipMsg);
      requestRender();
      task = await new Promise<string | null>((resolve) => {
        nextTaskResolver = resolve;
      });
    }

    // Take initial snapshot before the first task
    let beforeSnapshot = await snapshotWorkDir(workDir);

    while (task !== null && !QUIT_COMMANDS.has(task.trim().toLowerCase()) && task.trim() && !budgetHit && !quitRequested) {
      // Run the agent turn
      await runAgentTurn(task, taskLabel || task);
      taskLabel = '';

      // Snapshot and show diff
      const afterSnapshot = await snapshotWorkDir(workDir);
      const { created, modified } = diffWorkDirSnapshots(beforeSnapshot, afterSnapshot);
      beforeSnapshot = afterSnapshot; // Update for next iteration
      const changeSummary = created.length === 0 && modified.length === 0
        ? '(No files are created or modified.)'
        : [
            created.length > 0 ? `created: ${created.join(', ')}` : null,
            modified.length > 0 ? `modified: ${modified.join(', ')}` : null,
          ].filter(Boolean).join(' | ');

      const summaryMsg = new Markdown(
        dim(`\n[${sessionAgentLabel} ${budgetHit ? 'Budget reached' : quitRequested ? 'quit requested' : 'task done'} (${formatUsage(tokensUsed, turnsUsed, budget)})]\n`) +
        changeSummary,
        0, 1, currentTheme, dimStyle
      );
      conversationArea.addChild(summaryMsg);
      requestRender();

      // An explicit quit outranks the budget acknowledgment: the user already
      // said to stop, so don't ask them to confirm it a second time.
      if (quitRequested) {
        clearAgentTitle();
        break;
      }

      if (budgetHit) {
        // Budget enforcement stops the agent, not the session — require an
        // explicit acknowledgment before exiting so this reads as a deliberate
        // stop, not a hang (Rule 8: fail loud, don't just trail off).
        const ackMsg = new Markdown(dim(`\n[${sessionAgentLabel} budget] reached — press enter or type /q to exit:`), 1, 1, currentTheme, dimStyle);
        conversationArea.addChild(ackMsg);
        requestRender();
        // Wait for acknowledgment. New prompts do not start another task after
        // either limit is exhausted; tell the user instead of ignoring them.
        await new Promise<void>((resolve) => {
          nextTaskResolver = (value) => {
            if (budgetAcknowledgementAction(value) === 'exit') {
              resolve();
              return;
            }
            const limitMsg = new Markdown(dim(BUDGET_REACHED_RESPONSE), 1, 1, currentTheme, dimStyle);
            conversationArea.addChild(limitMsg);
            requestRender();
          };
        });
        clearAgentTitle();
        break;
      }

      // Wait for next task via nextTaskResolver
      task = await new Promise<string | null>((resolve) => {
        nextTaskResolver = resolve;
      });

      // Handle ! prefix for follow-up tasks: accumulate shell outputs
      shellOutputs = [];
      while (task !== null && task.startsWith('!')) {
        const cmd = task.slice(1).trim();
        if (!cmd) {
          task = await new Promise<string | null>((resolve) => {
            nextTaskResolver = resolve;
          });
          continue;
        }
        const shellMsg = new Markdown(dim(`[${sessionAgentLabel} shell] running: ${cmd}`), 0, 1, currentTheme, dimStyle);
        conversationArea.addChild(shellMsg);
        requestRender();
        try {
          const result = await runShellCommand(cmd, workDir);
          // Trimmed once, at the source — see the matching comment in the first
          // shell loop above.
          const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
          const exitMsg = new Markdown(dim(`[${sessionAgentLabel} shell] exit code: ${result.code}`), 0, 1, currentTheme, dimStyle);
          conversationArea.addChild(exitMsg);
          if (output) {
            conversationArea.addChild(shellOutputComponent(output));
            shellOutputs.push(output);
          }
          requestRender();
          task = await new Promise<string | null>((resolve) => {
            nextTaskResolver = resolve;
          });
        } catch (err) {
          const errMsg = new Markdown(dim(`[${sessionAgentLabel} shell] error: ${(err as Error).message}`), 0, 1, currentTheme, errorStyle);
          conversationArea.addChild(errMsg);
          requestRender();
          task = await new Promise<string | null>((resolve) => {
            nextTaskResolver = resolve;
          });
        }
      }
      // If we accumulated shell outputs and user entered a real task, combine them
      if (shellOutputs.length > 0 && task && task.trim() && !task.startsWith('!')) {
        taskLabel = task;
        task = shellOutputs.join('\n\n') + '\n\n' + task;
      } else if (!quitRequested && shellOutputs.length > 0 && (!task || !task.trim())) {
        // User entered nothing after shell commands: skip turn
        const skipMsg = new Markdown(dim(`[${sessionAgentLabel} shell] no task input — skipping turn`), 1, 1, currentTheme, dimStyle);
        conversationArea.addChild(skipMsg);
        requestRender();
        task = await new Promise<string | null>((resolve) => {
          nextTaskResolver = resolve;
        });
      }
    }
    // Sign off on a user-initiated exit (blank input, /q, /quit, /exit, or a
    // cancelled prompt). Not printed when the budget stopped the run — that
    // path already prints its own "Budget reached" acknowledgment above, and
    // the session ended on its own terms rather than because the user asked.
    if (!budgetHit) {
      const byeMsg = new Markdown(dim(`${sessionAgentLabel}: bye!`), 1, 1, currentTheme, dimStyle);
      conversationArea.addChild(byeMsg);
      requestRender();
      clearAgentTitle();
    }
  } finally {
    unsubscribeBudget();
    stopPersistentTui();
  }
}
