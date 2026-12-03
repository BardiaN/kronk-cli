// Per-command help for the REPL: `/help <command>`. Pure data plus a pure
// lookup, so the text is testable and other code (tab completion) can reuse
// the command names.
import { BUILTINS } from './presets.js';

export const COMMAND_HELP = {
  agents: {
    usage: '/agents',
    summary: 'the sub-agents the task tool can delegate to',
    detail: [
      'Lists each sub-agent, the tools it may use, and what it is for, then the default model and',
      'the step cap per task. A task can name a different served model itself.',
      'Prints a note instead when delegation is off (--no-subagents or KRONK_SUBAGENTS=false).',
    ],
  },
  auto: {
    usage: '/auto',
    summary: 'toggle autonomous mode',
    detail: [
      'Autonomous mode auto-approves tool calls and tells the model to run to completion.',
      'Typing it again turns it off. Refused when --deny (or denyUnapproved) is set, since that',
      'refuses every tool that needs approval.',
    ],
  },
  clear: {
    usage: '/clear',
    summary: 'reset the conversation',
    detail: [
      'Drops the conversation but keeps the model and settings, and stops background jobs.',
      'The cleared conversation starts a new saved session; the old one stays resumable.',
    ],
  },
  compact: {
    usage: '/compact',
    summary: 'replace the conversation with a summary of itself',
    detail: [
      'Asks the model to summarise the conversation and continues from the summary, freeing context',
      'window. If nothing is there to compact, or the summary comes back empty, the conversation',
      'is left unchanged.',
    ],
  },
  context: {
    usage: '/context',
    summary: 'how much of the context window is used',
    detail: [
      'Counts what the next request would carry: messages, tool definitions and attached images,',
      'against the model window. Also lists any folders you allowed the model to read outside the',
      'launch folder.',
    ],
  },
  exit: {
    usage: '/exit',
    summary: 'quit (alias: /quit)',
    detail: ['Stops background jobs and leaves the REPL. /quit does the same.'],
  },
  file: {
    usage: '/file <path>',
    summary: 'add a file to the conversation as context',
    detail: [
      'Works anywhere in a sentence: in this /file "a b.png" what is it? The path may be quoted,',
      'start with ~, or omit a hidden image extension.',
      'An image (PNG, JPEG, WebP or GIF, recognised by its bytes) is attached to your next message',
      'instead of being pasted as text.',
      'The path may be outside the launch folder: typing it is your consent.',
      'To type a literal /file, write \\/file.',
    ],
  },
  help: {
    usage: '/help [command]',
    summary: 'list the commands, or explain one',
    detail: [
      '/help alone lists every command. /help <command> shows its usage and details;',
      'the leading slash and the case do not matter (/help model, /help /Model).',
    ],
  },
  mcp: {
    usage: '/mcp',
    summary: 'list attached MCP servers and their tools',
    detail: [
      'Shows each attached server with its tool count, then its tools as server__tool.',
      'Prints a note when none are attached; start with --mcp to attach some.',
    ],
  },
  model: {
    usage: '/model <id>',
    summary: 'switch model',
    detail: [
      'Matches by substring against what Kronk is serving, preferring /AGENT variants.',
      'Switching re-reads that model\'s context window and output cap. /models lists the choices.',
    ],
  },
  models: {
    usage: '/models',
    summary: 'what Kronk is serving',
    detail: [
      'Lists served models with sizes and which are resident, and marks the one in use.',
      'Under each, its profile: dense or MoE, total and active parameters, tags such as fast or deep,',
      'measured tok/s once you have used it, and the context window. Override with "models" in the config.',
    ],
  },
  plan: {
    usage: '/plan <task>',
    summary: 'plan first, read-only, then approve and implement',
    detail: [
      'Runs one turn in which the model can only look (read_file, list_dir, search) and write a',
      'set_plan checklist; write_file, edit_file, bash, task and MCP tools are refused, under /auto too.',
      'Then you choose: y implements here, c clears the context and implements from the plan alone,',
      'anything else cancels. Ctrl-C at the question also cancels. Without a terminal the plan is',
      'printed and nothing is asked.',
    ],
  },
  presets: {
    usage: '/presets',
    summary: 'saved prompts',
    detail: [
      'Lists each preset with a one-line preview. Run one with /<name> [extra text]; $ARGS in a',
      'preset is replaced by that text, otherwise it is appended.',
      'Presets come from the config file, ~/.config/kronk-cli/prompts/<name>.md and',
      '.kronk/prompts/<name>.md, later winning. They load at startup. Built-in commands win over',
      'a preset of the same name.',
    ],
  },
  resume: {
    usage: '/resume [n]',
    summary: 'list or load saved sessions for this directory',
    detail: [
      'With no argument, lists this directory\'s other saved sessions.',
      'With n (a list number or an id), replaces the current conversation with that session.',
    ],
  },
  status: {
    usage: '/status',
    summary: 'configuration health',
    detail: [
      'Prints the version, server, model, config file and whether it parsed, the context file,',
      'hook counts (pre, post and interrupt), attached MCP servers and each model\'s profile, then lists anything silently',
      'not working: unknown config keys, malformed hooks, hooks matching no tool, failed MCP servers.',
      'Reads state gathered at startup, so it makes no network call.',
    ],
  },
  steps: {
    usage: '/steps [n|off]',
    summary: 'show or set the tool-call cap',
    detail: [
      'With no argument, shows the cap on tool calls per task. With a number, sets it; off, none,',
      'inf, unlimited or 0 removes it. The default is unlimited.',
    ],
  },
  tasks: {
    usage: '/tasks [n]',
    summary: 'sub-agent runs this session',
    detail: [
      'With no argument, lists the runs. With n, prints that run in full. This is only printed;',
      'it does not enter the conversation, so reading it costs no context.',
    ],
  },
  theme: {
    usage: '/theme [dark|light]',
    summary: 'show or pin the colour palette',
    detail: [
      'With no argument, shows the palette in use. dark or light (d or l) pins it, for when the',
      'terminal background was read wrong. Takes effect on the next line drawn.',
    ],
  },
  think: {
    usage: '/think',
    summary: 'turn reasoning off entirely',
    detail: [
      'Toggles whether the model reasons before answering. Off is much faster. Typing it again',
      'turns reasoning back on. See /thinking to only hide the reasoning.',
    ],
  },
  thinking: {
    usage: '/thinking',
    summary: 'show or hide the model\'s reasoning',
    detail: [
      'Toggles display of the reasoning. The model still reasons; use /think to stop that.',
    ],
  },
};

const ALIASES = { quit: 'exit' };

/**
 * Every command name, without the slash, sorted: BUILTINS (src/presets.js, the
 * list the REPL and tab completion use) minus aliases, which share their
 * target's entry. test/help.test.js fails if an entry and BUILTINS drift apart.
 */
export const COMMAND_NAMES = [...BUILTINS].filter((n) => !Object.hasOwn(ALIASES, n)).sort();

/** `/Model`, ` model `, `MODEL` -> `model`; aliases resolved. */
export function normalizeCommand(arg) {
  const w = String(arg ?? '').trim().replace(/^\/+/, '').toLowerCase().split(/\s+/)[0];
  return Object.hasOwn(ALIASES, w) ? ALIASES[w] : w;
}

function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Commands close to a mistyped name: prefix or substring hits, then small edit distance. */
export function closeMatches(word) {
  if (!word) return [];
  const names = [...COMMAND_NAMES, ...Object.keys(ALIASES)];
  return names.filter((n) => n.startsWith(word) || word.startsWith(n) || n.includes(word)
    || distance(n, word) <= 2);
}

/**
 * Lines of help for `/help <arg>`. Plain text, no colour; the caller styles it.
 * `found` is false for an unknown command.
 */
export function helpFor(arg) {
  const word = normalizeCommand(arg);
  const entry = Object.hasOwn(COMMAND_HELP, word) ? COMMAND_HELP[word] : null;
  if (entry) {
    return { found: true, lines: [`${entry.usage} — ${entry.summary}`, ...entry.detail.map((l) => `  ${l}`)] };
  }
  const near = closeMatches(word);
  const hint = near.length
    ? ` Did you mean ${near.map((n) => `/${n}`).join(', ')}?`
    : ' /help lists the commands.';
  return { found: false, lines: [`unknown command "${String(arg).trim()}".${hint}`] };
}
