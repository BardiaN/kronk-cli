#!/usr/bin/env node
import { stdin, stdout } from 'node:process';
import { homedir } from 'node:os';
import { readFile } from 'node:fs/promises';
import { config, configInfo, DEFAULT_MODEL, applyLimits, shouldPreserveThinking, warnIfInsecure, warnConfigProblems } from './config.js';
import { statusReport } from './status.js';
import { refreshProfiles, withinBudget, describeModel, unmatchedOverrides, offerable } from './profiles.js';
import { runInterrupt, drainInterrupts, toolInFlight, resetTools } from './hooks.js';
import { listModels, listModelDetails, listLoaded, modelLimits, tokenize, modelSeesImages } from './client.js';
import { pickDefault, chatModels, ensureLoaded } from './boot.js';
import { resolveModel } from './resolve.js';
import { runTurn, SYSTEM, SYSTEM_AUTO } from './agent.js';
import { isSteering } from './steer.js';
import { c, banner, statusLine, contextLines } from './ui.js';
import { resolveTheme, theme, useTheme } from './theme.js';
import { projectContext } from './context.js';
import { forRequest } from './reasoning.js';
import { helpFor } from './help.js';
import { resolveFileArg, classifyBytes } from './filearg.js';
import { mentionsFile, startsWithPath, parseFileRefs, isBareRef, resolves, buildFileMessage } from './fileref.js';
import { loadImage, buildContent, textOf, hasImage, warnNoVisionOnce, forWire } from './image.js';
import { compact, report } from './compact.js';
import { loadServers, McpHub, reportFailures } from './mcp.js';
import { resolveSandbox, sandbox, killAllJobs, TOOLS, consentFile, readGrantLines, session as toolSession } from './tools.js';
import { readPromptHead, readPromptChoices, parseReadAnswer } from './readaccess.js';
import { parseArgv } from './argv.js';
import { resolveApprovalMode, decideApproval } from './approval.js';
import { PLAN_TOOLS, settlePlanAnswer, parsePlanCommand, planPrompt, parsePlanAnswer, planText, implementPrompt } from './planmode.js';
import { plan } from './plan.js';
import { deferredPrompt } from './prompt.js';
import { completerFor } from './complete.js';
import { requestSuggestion, worthAsking } from './suggest.js';
import { AGENTS, setServedModels, taskTools } from './subagent.js';
import { runLines, transcriptLines, sweep, cleanup } from './tasklog.js';
import { runSetup, runKronk, SETUP_USAGE, needsAgentProfile } from './setup.js';
import { runRescue } from './rescue.js';
import { VERSION, parseKronkVersion } from './version.js';
import { updateStatus } from './update.js';
import {
  loadPresets, resolveInvocation, listPresets, commandWord, userPromptsDir, projectPromptsDir,
} from './presets.js';
import { termStatus } from './termstatus.js';
import {
  newSessionId, findSession, sessionElsewhere, unreadableSessions, listSessions, listLines, summary, trySave, storable,
  restoreMessages, hasConversation, countTurns,
} from './session.js';

// ---- argv -------------------------------------------------------------
const args = parseArgv(process.argv.slice(2));
if (args.error) {
  // A usage error is not a conversation: stderr, exit 2, nothing sent anywhere.
  console.error(`\n${args.error}\n`);
  process.exit(2);
}

if (args.help && args.words[0] === 'setup') {
  console.log(SETUP_USAGE);
  process.exit(0);
}

if (args.help) {
  console.log(`
  kronk-cli — a terminal agent for local models served by Kronk

  USAGE
    kronk-cli                       start the interactive REPL
    kronk-cli "<prompt>"            run one prompt and exit
    <cmd> | kronk-cli "<prompt>"    pipe stdin in as extra context

  SUBCOMMANDS
    kronk-cli setup [--model <id>] [--context <n>] [-y] [--dry-run]
                                    pull the model, write its /AGENT profile to
                                    ~/.kronk/models/model_config.yaml, restart Kronk;
                                    --model takes an id or a fragment, as -m does
                                    (kronk-cli setup --help for details)

    kronk-cli rescue "<prompt>" [--role explore|code] [--model <id>] [-y|-a|--deny] [--steps <n>] [--json]
                                    submit a self-contained task; runs detached,
                                    prints a job id and exits immediately
    kronk-cli rescue status <id> [--json]
                                    queued | running (step n) | done | stopped
                                    | interrupted | failed
    kronk-cli rescue wait <id> [--json]
                                    block until the job lands, then print its
                                    report; exit code is done 0, stopped 1,
                                    interrupted 2, failed 3
    kronk-cli rescue result <id> [--json]
                                    print the report; refuses (exit 4) if the
                                    job has not reached one of those four states yet
                                    without -y/-a, a rescue job refuses any tool
                                    that needs approval rather than asking nobody

  OPTIONS
    -l, --models        list the models Kronk is serving, then exit
        --no-context    skip the startup scan of the working directory
        --no-compact    never auto-compact; fail instead when the window fills
        --no-warm       don't preload the model; let the first prompt trigger it
        --mcp [names]   attach MCP servers; bare for all, or a comma list
        --mcp-list      show configured MCP servers and their tools, then exit
    -r, --resume [id]   continue the most recent session started in this
                        directory, or the one with that id (see --sessions)
        --sessions      list the saved sessions for this directory, then exit
    -m, --model <id>    model to use; substring is enough, /AGENT profiles win
                        default: ${DEFAULT_MODEL}
    -a, --auto          autonomous: approve tools automatically, finish the task
    -y, --yes           approve tools automatically (no autonomous prompt)
        --deny          refuse every tool that needs approval, and tell the model;
                        cannot be combined with -y or -a
        --no-think      disable the model's reasoning pass (faster)
        --no-subagents  remove the task tool; no delegation
        --no-term-status
                        don't set the window title, tab progress or bell
        --steps <n>     cap tool calls per task (default: unlimited)
    -h, --help          this message
    -v, --version       print the kronk-cli version, and Kronk's if it can be
                        had without a network call, then exit
        --              end option parsing; everything after is the prompt

  ENVIRONMENT
    KRONK_URL           default http://localhost:11435/v1
    KRONK_TOKEN         any non-empty value when Kronk runs open
    KRONK_MODEL         overrides the default model
    KRONK_MODEL_CONFIG  path to Kronk's model_config.yaml, used by setup
    KRONK_MAX_TOKENS    output cap per response; overrides the cap the
                        chosen model's own profile sets (8192 if it sets none)
    KRONK_MAX_STEPS     cap on tool calls per task (default unlimited)
    KRONK_DENY_UNAPPROVED
                        set to 1 to refuse tools that need approval (as --deny);
                        an explicit -y or -a overrides it
    KRONK_NO_THINK      set to 1 to disable reasoning
    KRONK_PRESERVE_THINKING
                        false to stop pinning earlier think blocks in the
                        prompt (smaller prompts, cache lost on every turn)
    KRONK_THEME         dark or light to pin the palette; default auto, which
                        asks the terminal for its background colour
    KRONK_WARM          false to skip the boot-time model preload
    KRONK_AUTO_COMPACT  false to disable automatic compaction
    KRONK_COMPACT_AT    fraction of the window that triggers it (default 0.85)
    KRONK_SUBAGENTS     false to remove the task tool
    KRONK_SUBAGENT_MODEL
                        default model for a task that names none itself
                        (default: the main model) — a task can pick its own
                        from what Kronk is serving, see /agents
    KRONK_SUBAGENT_STEPS
                        tool-call cap for one delegated task (default 40)
    KRONK_TERM_STATUS   0 to stop setting the window title, tab progress and
                        the long-turn bell (default on, TTY only)
    KRONK_TERM_BELL_AFTER
                        seconds a turn must run before it rings (default 10)
    KRONK_SESSION_DIR   where REPL sessions are saved for --resume
                        (default: ~/.local/state/kronk-cli/sessions)
    KRONK_UPDATE_CHECK  false to never ask the package manager whether a
                        newer kronk-cli exists (default true)

  Config file: ~/.kronk-cli.json
`);
  process.exit(0);
}

if (args.version) {
  // package.json's version, not a network call, not the server — this must
  // print with no Kronk running, which is the common case for `--version`.
  console.log(`kronk-cli ${VERSION}`);
  // A cheap, short-timeout, local-only ask: no server round trip, and never
  // held open past the timeout if `kronk` itself hangs. Kronk's own API
  // exposes no version field anywhere client.js already reads (checked
  // before writing this), so the binary on disk is the only source there is.
  try {
    const { code, output } = await runKronk(['--version'], { timeoutMs: 3000 });
    const v = code === 0 ? parseKronkVersion(output) : null;
    if (v) console.log(`kronk    ${v}`);
  } catch {
    // No `kronk` on PATH, or it did not behave — say nothing rather than guess.
  }
  process.exit(0);
}

// --auto: run the whole task unattended (implies --yes)
const AUTO = args.auto;
const AUTO_YES = args.yes || AUTO;
// ask | allow | deny — src/approval.js. `deny` refuses a gated call at once and
// tells the model why, so an unattended run carries on instead of stalling.
const APPROVAL = resolveApprovalMode({
  yes: args.yes, auto: args.auto, deny: args.deny, denyDefault: config.denyUnapproved,
}).mode;

// Off for a pipe, TERM=dumb, the flag, the env var or the config key. Every
// exit path restores the user's title and clears the tab progress: 'exit'
// covers a normal end, process.exit() and a crash; the signals below it are
// the ones that skip 'exit' unless something turns them into one.
const term = termStatus({
  enabled: config.termStatus && !args.noTermStatus,
  bellAfterMs: config.termBellSeconds * 1000,
});
if (term.active) {
  process.on('exit', () => term.restore());
  for (const [sig, code] of [['SIGTERM', 143], ['SIGHUP', 129]]) process.on(sig, () => process.exit(code));
}

/** `~/Library/Keychains` reads better than the absolute path in a prompt. */
const tilde = (p) => (p.startsWith(`${homedir()}/`) ? `~/${p.slice(homedir().length + 1)}` : p);
const SHOW_MODELS = args.models;
const SHOW_MCP = args.mcpList;
const NO_CONTEXT = args.noContext;
// `--mcp` alone attaches everything configured; `--mcp nx,kronk` narrows it.
const MCP_ON = args.mcp;
const MCP_WANTED = args.mcpNames;

if (args.noThink) config.noThink = true;
if (args.noSubagents) config.subagents = false;
if (args.noCompact) config.autoCompact = false;
if (args.noWarm) config.warm = false;
if (args.model) config.model = args.model;
if (args.steps !== null) config.maxSteps = args.steps;

// The ids Kronk served when last asked, for Tab completion of `/model`.
let servedIds = [];

async function boot() {
  let ids;
  try {
    ids = await listModels();
  } catch (e) {
    console.error(c.red(`\n  Cannot reach Kronk at ${config.baseUrl}`));
    console.error(c.grey(`  ${e.message}`));
    console.error(c.grey('  Start it with:  kronk server start --detach\n'));
    process.exit(1);
  }
  if (!ids.length) {
    console.error(c.red('\n  Kronk is running but has no models.'));
    console.error(c.grey('  Pull one:  kronk model pull unsloth/Qwen3.6-35B-A3B-UD-Q4_K_M\n'));
    process.exit(1);
  }
  // Fall back to the configured default before guessing.
  if (!config.model && ids.includes(DEFAULT_MODEL)) config.model = DEFAULT_MODEL;

  // Exact id wins. Otherwise take a substring match, preferring an /AGENT
  // profile — each profile is a SEPARATE resident copy in the pool, so
  // picking the wrong one silently loads a second 20 GB instance. One
  // resolver (src/resolve.js) for this and for the identical problem below.
  if (config.model) {
    const hit = resolveModel(config.model, ids);
    if (hit) config.model = hit;
    else {
      console.error(c.yellow(`  no model matching "${config.model}" — falling back`));
      config.model = null;
    }
  }
  if (!config.model) config.model = pickDefault(ids);

  // Resolved against what Kronk is actually serving, exactly like the main
  // model: a substring in the config file that matches nothing would otherwise
  // only surface as a 404 in the middle of somebody's first delegated task.
  if (config.subagentModel) {
    const hit = resolveModel(config.subagentModel, ids);
    if (hit) config.subagentModel = hit;
    else {
      console.error(c.yellow(`  no model matching "${config.subagentModel}" for sub-agents`
        + ' — they will use the main model'));
      config.subagentModel = null;
    }
  }

  // What a delegated task's own `model` argument may name — see the `task`
  // tool in src/subagent.js. `chatModels` is a wider list than the one
  // `pickDefault` above chose the session's model from, and deliberately so:
  // picking one default prefers a tuned /AGENT profile outright, while
  // offering a menu must keep the models that have no profile, because the
  // small fast one a survey should be sent to is usually one of them.
  // Profiling runs beside the model load below and is awaited, bounded, only
  // when the task tool's list is built: a stalled description must not delay a prompt.
  const profiling = refreshProfiles(ids);
  servedIds = ids;

  if (config.warm) await ensureLoaded(ids);

  // After `ensureLoaded`, which may have fallen back to a different model
  // than the one asked for. Reading the profile before that point would
  // describe a model this session is not using.
  applyLimits(await modelLimits(config.model));

  await withinBudget(profiling);
  setServedModels(chatModels(ids));

  // The sub-agent model's own profile is no longer resolved here: a task can
  // run on any served model now, not only the one configured for delegation,
  // so src/subagent.js resolves and caches each one's limits the first time a
  // task actually runs on it — see `limitsFor` there.
  return ids;
}

/**
 * Move the session onto another model, limits and all.
 *
 * `/model` used to assign `config.model` and stop there, so a switch to a 32k
 * model kept compacting against the previous model's 131k window and kept
 * sending `preserve_thinking` to a template that never declared it. Every
 * limit is a property of the selected model, so every limit is re-read here.
 */
async function switchModel(id) {
  config.model = id;
  applyLimits(await modelLimits(id));
  return id;
}

const gb = (n) => `${(n / 1e9).toFixed(1)} GB`;

/** Connect the MCP servers the user asked for. Never fatal. */
async function startMcp() {
  if (!MCP_ON) return null;
  const all = await loadServers(process.cwd());
  const specs = MCP_WANTED
    ? Object.fromEntries(Object.entries(all).filter(([n]) => MCP_WANTED.includes(n)))
    : all;

  const missing = (MCP_WANTED ?? []).filter((n) => !all[n]);
  for (const n of missing) console.log(c.yellow(`  mcp ${n}: not configured`));
  if (!Object.keys(specs).length) return null;

  const hub = await new McpHub().connect(specs);
  reportFailures(hub.failures);
  const n = hub.routes.size;
  if (n) {
    console.log(c.grey('  mcp      ') + hub.summary() + c.grey(` · ${n} tools`));
    if (n > 25) {
      console.log(c.yellow(`  ${n} MCP tools is a lot for a local model — narrow it with --mcp <names>`));
    }
  }
  process.on('exit', () => hub.close());
  return hub;
}

/** `--mcp-list` — what is configured, what connects, what it exposes. */
async function showMcp() {
  const specs = await loadServers(process.cwd());
  const names = Object.keys(specs);
  if (!names.length) {
    console.log(c.grey('\n  No MCP servers configured.'));
    console.log(c.grey('  Looked in ~/.claude.json, ./.mcp.json, ~/.kronk-cli.json, ./.kronk-cli.json\n'));
    return;
  }
  console.log(c.grey(`\n  ${names.length} configured — connecting…\n`));
  const hub = await new McpHub().connect(specs);
  for (const name of names) {
    const server = hub.servers.get(name);
    const spec = specs[name];
    const via = spec.url ?? `${spec.command} ${(spec.args ?? []).join(' ')}`.trim();
    if (!server) {
      const f = hub.failures.find((x) => x.name === name);
      console.log(`  ${c.red('✗')} ${c.bold(name)}  ${c.grey(via)}`);
      console.log(c.red(`      ${f?.error.slice(0, 200) ?? 'failed'}`));
      continue;
    }
    console.log(`  ${c.green('●')} ${c.bold(name)}  ${c.grey(via)}`);
    for (const t of server.tools) {
      console.log(`      ${c.grey(`${name}__`)}${t.name}`);
    }
  }
  console.log(c.grey(`\n  attach with: kronk-cli --mcp ${names.slice(0, 2).join(',')}\n`));
  hub.close();
}

/** `kronk-cli --models` — what Kronk is serving, and what is resident. */
async function showModels() {
  let ids, details, loaded;
  try {
    [ids, details, loaded] = await Promise.all([listModels(), listModelDetails(), listLoaded()]);
  } catch (e) {
    console.error(c.red(`  Cannot reach Kronk at ${config.baseUrl}`));
    console.error(c.grey(`  ${e.message}`));
    process.exit(1);
  }
  if (!ids.length) {
    console.log(c.yellow('  Kronk is running but serving no models.'));
    console.log(c.grey('  kronk model pull unsloth/Qwen3.6-35B-A3B-UD-Q4_K_M'));
    return;
  }

  await withinBudget(refreshProfiles(ids, { details: async () => details }));
  const byId = new Map(details.map((d) => [d.id, d]));
  const live = new Map((Array.isArray(loaded) ? loaded : []).map((l) => [l.id, l]));
  const selected = config.model ?? (ids.includes(DEFAULT_MODEL) ? DEFAULT_MODEL : ids[0]);
  const w = Math.max(...ids.map((i) => i.length));

  console.log();
  for (const id of ids) {
    const d = byId.get(id);
    const l = live.get(id);
    const mark = id === selected ? c.green('●') : c.grey('○');
    const tags = [];
    if (d?.size) tags.push(gb(d.size));
    if (d?.has_projection && !describeModel(id)) tags.push('vision');
    if (l) tags.push(c.cyan(`loaded ${gb(l.vram_total)}${l.active_streams ? ` · ${l.active_streams} active` : ''}`));
    console.log(`  ${mark} ${id.padEnd(w)}  ${c.grey(tags.join(' · '))}`);
    const profile = describeModel(id, { ttft: true });
    if (profile) console.log(c.grey(`    ${' '.repeat(w)}  ${profile}`));
    if (needsAgentProfile(id, ids, offerable(id))) {
      console.log(c.grey(`    ${' '.repeat(w)}  no /AGENT profile: kronk-cli setup --model ${id}`));
    }
  }

  const totalLive = [...live.values()].reduce((a, b) => a + (b.vram_total ?? 0), 0);
  if (totalLive) console.log(c.grey(`\n  resident: ${gb(totalLive)}`));
  console.log(c.grey(`  default:  ${selected}`));
  console.log(c.grey(`  select:   kronk-cli -m <substring>\n`));
}

const HELP = `
  ${c.bold('/models')}          list models Kronk is serving
  ${c.bold('/model <id>')}      switch model
  ${c.bold('/file <path>')}     add a file as context (quotes, ~, and a hidden .png are fine); an image rides with your next message.
                    A path outside the launch folder is fine here: typing it is your consent.
  ${c.bold('/thinking')}        show/hide the model's reasoning
  ${c.bold('/think')}           turn reasoning off entirely (much faster)
  ${c.bold('/auto')}            autonomous mode: auto-approve tools, run to completion
  ${c.bold('/steps [n|off]')}   cap tool calls per task (default: unlimited)
  ${c.bold('/agents')}          sub-agents you can delegate to with the task tool
  ${c.bold('/tasks [n]')}       sub-agent runs this session; with n, one in full
  ${c.bold('/mcp')}             list attached MCP servers and their tools
  ${c.bold('/status')}          configuration health: config file, hooks, MCP, unknown keys
  ${c.bold('/presets')}         saved prompts; run one with /<name> [extra text]
  ${c.bold('/context')}         how much of the context window is used
  ${c.bold('/theme [d|l]')}     dark or light palette, for when the terminal guessed wrong
  ${c.bold('/plan <task>')}     plan first (read-only), then approve: implement here, or clear the context and implement from the plan alone
  ${c.bold('/compact')}         replace the conversation with a summary of itself
  ${c.bold('/resume [n]')}      list saved sessions for this directory; with n, load one
  ${c.bold('/clear')}           reset the conversation
  ${c.bold('/exit')}            quit

  ${c.grey('Tab completes a command and its argument; on an empty prompt it accepts the suggested next message.')}
  ${c.grey('/help <command> explains one command in detail')}
  ${c.dim('while typing: Ctrl-_ undo · Ctrl-^ redo')}
`;

/**
 * System prompt plus a primer about the directory we were launched in: layout,
 * git state, and any AGENTS.md / CLAUDE.md the project ships. Gathered once so
 * the model does not have to spend its first tool call working out where it is.
 */
async function systemMessage(auto) {
  const base = auto ? SYSTEM_AUTO : SYSTEM;
  if (NO_CONTEXT) return { content: base, ctx: null };
  const ctx = await projectContext(process.cwd());
  // Kept for the sub-agents, which get the same primer without paying for the
  // scan again — see systemFor in src/subagent.js.
  config.projectPrimer = ctx.text;
  const budget = config.contextWindow
    ? `\n\nYour context window is ${config.contextWindow.toLocaleString()} tokens, shared by `
      + `everything in this conversation: these instructions, file contents you read, command `
      + `output, and your own replies. When you plan work that must fit in one context, size it `
      + `against that number and say what you assumed.`
    : '';
  return { content: `${base}${budget}\n\n---\n\n${ctx.text}`, ctx };
}

/**
 * Read piped stdin, if any.
 *
 * Guarded by a timeout: when this runs under CI, a background job, or any shell
 * that hands us an open-but-idle pipe, an unguarded `for await` never returns
 * and the process hangs before printing anything.
 */
async function readStdin(timeoutMs) {
  if (stdin.isTTY) return '';
  let timer;
  const collect = (async () => {
    let out = '';
    for await (const chunk of stdin) out += chunk;
    return out.trim();
  })();
  const bail = new Promise((res) => {
    timer = setTimeout(() => res(''), timeoutMs);
    timer.unref?.();
  });
  try { return await Promise.race([collect, bail]); }
  finally { clearTimeout(timer); }
}

/** One prompt, one answer, exit — for scripts and pipes. */
async function oneShot(prompt) {
  await boot();
  const mcp = await startMcp();
  const { content } = await systemMessage(AUTO);
  const messages = [
    { role: 'system', content },
    { role: 'user', content: prompt },
  ];
  const ac = new AbortController();
  let interrupted = false;
  process.on('SIGINT', () => {
    // A second Ctrl-C while the first is still draining the hook or unwinding
    // the turn is a hard stop. 'exit' still kills the bash jobs.
    if (interrupted) process.exit(130);
    interrupted = true;
    runInterrupt(config.hooks, { tool: toolInFlight(), model: config.model });
    ac.abort();
  });

  // One shot prints no banner, so the mode that auto-approves every command was
  // also the one that said nothing about what was confining them. On stderr, so
  // piping the answer somewhere still gets just the answer.
  if (resolveSandbox() === 'none' && AUTO_YES) {
    console.error(c.yellow(`  warning: shell commands run unconfined — ${sandbox.reason}`));
  }

  const approve = async (name) => {
    const verdict = decideApproval(APPROVAL);
    if (verdict !== null) return verdict;
    console.log(c.yellow(`  ✗ ${name} needs approval; re-run with --yes to allow it`));
    return false;
  };

  // Nobody is here to answer, and this mode already auto-approves everything
  // else. Granting silently would reproduce the exact failure #21 is about —
  // `gh` reporting a broken login — in the mode where it is hardest to notice,
  // so it is announced. On stderr, so a piped stdout still carries only the
  // answer.
  const grant = async (binary, paths) => {
    if (!AUTO_YES) return 'no';
    console.error(c.grey(`  granted read-only ${paths.map(tilde).join(', ')} to ${binary} (--yes)`));
    return 'yes';
  };
  term.working();
  try {
    await runTurn({
      messages, model: config.model, signal: ac.signal, approve, grant, mcp, auto: AUTO,
    });
  } catch (e) {
    if (e.name !== 'AbortError') { console.error(c.red(`  ${e.message}`)); process.exitCode = 1; }
  } finally {
    mcp?.close();
    term.ready();
    await drainInterrupts();
    // 128 + SIGINT, as a shell reports a process Ctrl-C killed. After the drain
    // so the hook has run, and over a plain failure: the interrupt is the cause.
    if (interrupted) process.exitCode = 130;
  }
}

async function main() {
  // Before anything reaches the network, on every path through the program.
  warnIfInsecure();
  // A config file that does not parse used to be read as {} without a word.
  warnConfigProblems();

  // At startup, not only at exit: the transcripts worth sweeping are the ones
  // a crash left behind, and the exit path that would have removed them is the
  // path that did not run.
  sweep();

  // Subcommands are dispatched before the one-shot path below, so `setup` is
  // never mistaken for a one-word prompt and sent to the model.
  if (args.words[0] === 'setup') {
    if (args.words.length > 1) {
      console.error(`\n  setup takes no arguments — got: ${args.words.slice(1).join(' ')}\n`);
      process.exitCode = 2;
      return;
    }
    process.exitCode = await runSetup({
      model: args.model,
      context: args.context,
      yes: args.yes,
      dryRun: args.dryRun,
    });
    return;
  }

  // Same reasoning as `setup` just above: reserved before the one-shot path
  // gets a chance to read the rest of the line as a prompt.
  if (args.words[0] === 'rescue') {
    process.exitCode = await runRescue(args);
    return;
  }

  if (args.sessions) {
    const found = listSessions();
    if (!found.length) console.log(c.grey('  no saved sessions for this directory'));
    else {
      console.log();
      listLines(found).forEach((l) => console.log(`  ${l}`));
      console.log(c.grey('\n  continue one with: kronk-cli --resume [id]\n'));
    }
    return;
  }

  if (SHOW_MODELS) { await showModels(); return; }
  if (SHOW_MCP) { await showMcp(); process.exit(0); }

  // non-interactive: `kronk-cli "prompt"` or `echo prompt | kronk-cli`
  const inline = args.words.join(' ').trim();
  // With an inline prompt, stdin is optional extra context — don't block on it.
  // Without one, stdin IS the prompt, so wait longer before giving up.
  const piped = await readStdin(inline ? 200 : 10_000);
  const oneShotPrompt = inline && piped ? `${inline}\n\n${piped}` : (inline || piped);
  if (oneShotPrompt) {
    if (args.resume) {
      console.error('\n  --resume continues an interactive session; drop the prompt, or drop --resume\n');
      process.exitCode = 2;
      return;
    }
    // stdin has given us everything it is going to. When it is a pipe the
    // caller never closes — a script, an editor task, a CI step — the read
    // above stays pending and its handle would keep the process alive long
    // after the answer was printed. Let go of it before answering.
    stdin.pause();
    stdin.unref?.();
    await oneShot(oneShotPrompt);
    return;
  }

  // Before readline takes stdin, because settling the palette may mean asking
  // the terminal for its background colour and reading the reply in raw mode.
  await resolveTheme({ prefer: config.theme, input: stdin, output: stdout });

  // Not created yet: the interface is opened by the first question, below.
  // Everything between here and there — the model load, the project scan, the
  // MCP connections — is time somebody may spend typing, and readline emits
  // lines whether or not anything is listening. See src/prompt.js.
  let ac = null;
  let planQuestion = false;
  const rl = deferredPrompt({
    input: stdin,
    output: stdout,
    historySize: 500,
    // Ghost-text prediction of the next message — src/suggest.js. Only where
    // a person is typing: never piped, never --auto (/auto is checked per turn).
    suggestions: config.suggest && !AUTO && stdin.isTTY && stdout.isTTY,
    // Tab on a slash command. Sources are read at Tab time, so they see the
    // model list, presets and sessions as they are then. TTY only.
    completer: completerFor(stdin, {
      models: () => servedIds,
      sessions: () => listSessions().map((x) => x.id),
      presets: () => presets,
    }),
    // Ctrl-C aborts the in-flight request instead of killing the process.
    onSigint: () => {
      if (ac) {
        // Before the abort unwinds the turn, so the tool it was in is still known.
        runInterrupt(config.hooks, { tool: toolInFlight(), model: config.model });
        ac.abort(); ac = null; console.log(c.yellow('\n  interrupted'));
      }
      // Ctrl-C at the plan question is "no", not "quit".
      else if (planQuestion) { console.log(); rl.answer('n'); }
      else { console.log(); rl.close(); }
    },
  });

  // Synchronous and cheap — a cache-file read, never a subprocess on this
  // path — so it costs nothing to call before `boot()`'s network round trips.
  // See src/update.js for why this never waits on a package manager.
  const update = updateStatus();

  await boot();
  const { content, ctx } = await systemMessage(AUTO);
  console.log(banner(config.model, config.baseUrl, update));

  // Information, not a failure: the profile is doing exactly what it was
  // told to, it's just not what the model's own GGUF recommends. One-shot
  // mode never reaches this line because it never prints the banner either.
  if (config.samplingOverride) {
    const named = config.samplingOverride
      .map((d) => `${d.param} ${d.effective} (model recommends ${d.model})`)
      .join(', ');
    console.log(c.grey(`  note     profile overrides the model's own sampling: ${named}`));
  }

  const mcp = await startMcp();

  if (ctx) {
    const bits = [process.cwd().replace(process.env.HOME ?? '', '~')];
    if (ctx.isGit) bits.push('git');
    if (ctx.agentFile) bits.push(c.green(ctx.agentFile));
    if (config.contextWindow) bits.push(c.grey(`${(config.contextWindow / 1000).toFixed(0)}k ctx`));
    console.log(c.grey(`  context`) + `  ${bits.join(c.grey(' · '))}`);
  }

  // Say which of the two confinements is actually in force. Printing nothing
  // would let the README's word "sandbox" stand in for a guarantee the kernel
  // is not making on this machine.
  const backend = resolveSandbox();
  console.log(`${c.grey('  sandbox')}  ${backend === 'none'
    ? c.yellow(`paths only — ${sandbox.reason}, shell commands are unconfined`)
    : c.grey(`paths + ${backend}`)}\n`);

  const messages = [{ role: 'system', content }];
  // Images from /file wait here for the next message rather than becoming a
  // turn of their own: a picture with no question would just draw a reply.
  const pendingImages = [];

  // One file per session, rewritten after each completed turn. A resumed
  // session keeps writing to its own file rather than forking a new one.
  let session = { id: newSessionId(), createdAt: new Date().toISOString() };
  const persist = () => {
    if (!hasConversation(messages)) return;
    trySave({
      ...session,
      cwd: process.cwd(),
      model: config.model,
      updatedAt: new Date().toISOString(),
      turns: countTurns(messages),
      messages: storable(messages),
    });
  };
  const loadSession = (s) => {
    messages.splice(0, messages.length, ...restoreMessages(messages, s.messages));
    session = { id: s.id, createdAt: s.createdAt };
    config.lastUsed = 0;
    console.log(c.grey(`  resumed ${s.id} · ${summary(s)}`));
    if (s.model && s.model !== config.model) {
      console.log(c.grey(`  it ran on ${s.model}; still using ${config.model} — /model to switch`));
    }
  };
  if (args.resume) {
    const s = findSession(process.cwd(), args.resumeId);
    const bad = unreadableSessions(process.cwd());
    if (bad.length) {
      console.log(c.yellow(`  ${bad.length} saved session file${bad.length === 1 ? '' : 's'} here could not be read and ${bad.length === 1 ? 'was' : 'were'} skipped (${bad[0]})`));
    }
    if (s) {
      loadSession(s);
    } else {
      const there = sessionElsewhere(process.cwd(), args.resumeId);
      if (there) {
        console.log(c.yellow(there.folder
          ? `  session ${there.id} belongs to ${there.folder}, not this folder — to resume it: cd ${JSON.stringify(there.folder)} && kronk-cli --resume ${there.id}`
          : `  session ${there.id} was saved from a different folder, not this one — cd there and run: kronk-cli --resume ${there.id}`));
        console.log(c.grey('  starting fresh here'));
      } else {
        console.log(c.yellow(args.resumeId
          ? `  no saved session "${args.resumeId}" for this directory — starting fresh`
          : '  no saved session for this directory — starting fresh'));
      }
    }
  }
  // The system prompt is the one record of which mode we are in — /auto rewrites
  // it — so both the status line and the turn read the answer from there.
  const isAuto = () => messages[0].content.startsWith(SYSTEM_AUTO);

  let autoApprove = AUTO_YES;
  const approve = async (name) => {
    const verdict = decideApproval(autoApprove ? 'allow' : APPROVAL);
    if (verdict !== null) return verdict;
    term.approval();
    let a;
    try { a = (await rl.question(c.yellow(`  approve ${name}? [y/N] `), { fresh: true })).trim().toLowerCase(); }
    finally { term.working(); }
    return a === 'y' || a === 'yes';
  };

  // A read outside the launch folder is a question, not a refusal — but only to
  // someone who can answer it. A pipe, or --deny, gets no prompt and the tool
  // refuses on its own. --yes/--auto are about writes and commands, so they do
  // not answer this one: with a terminal, it is still asked.
  const readAccess = APPROVAL === 'deny' || !(stdin.isTTY && stdout.isTTY) ? null : async ({ path, folder, wide, root }) => {
    console.log(c.yellow(`  ${readPromptHead(root, path)}`));
    term.approval();
    let a;
    try { a = await rl.question(c.yellow(`  ${readPromptChoices(folder, wide)}`), { fresh: true }); }
    finally { term.working(); }
    return parseReadAnswer(a, Boolean(folder));
  };

  // Read-only, and said so: the answer to "why is my gh broken" should not be a
  // flag you had to know about before you started. `always` writes the path to
  // ~/.kronk-cli.json so the next session does not ask.
  const grant = async (binary, paths) => {
    if (APPROVAL === 'deny' && !autoApprove) return 'no';   // no prompt in this mode, for this either
    if (autoApprove) {
      console.error(c.grey(`  granted read-only ${paths.map(tilde).join(', ')} to ${binary} (--yes)`));
      return 'yes';
    }
    console.log(c.yellow(`  ${binary} reads ${paths.map(tilde).join(', ')}, which the sandbox denies.`));
    term.approval();
    let a;
    try {
      a = (await rl.question(c.yellow('  allow read-only access for this session? [y/N/always] '), { fresh: true }))
        .trim().toLowerCase();
    } finally { term.working(); }
    if (a === 'always' || a === 'a') return 'always';
    return a === 'y' || a === 'yes' ? 'yes' : 'no';
  };

  // Read once at startup: a preset edited mid-session takes a restart, which
  // keeps the shadowed-name warning honest and the dispatch a plain lookup.
  const { presets, shadowed, invalid } = loadPresets({
    fromConfig: config.presets,
    userDir: userPromptsDir(),
    projectDir: projectPromptsDir(process.cwd()),
  });
  if (invalid.length) {
    console.error(c.yellow(`  presets skipped because the name is not lowercase letters, digits and hyphens ([a-z0-9-]+): ${invalid.join(', ')}`));
  }
  if (shadowed.length) {
    console.error(c.yellow(`  presets ignored because a built-in command has the name: ${
      shadowed.map((n) => `/${n}`).join(', ')}`));
  }

  // One user message and the turn it starts. `only` restricts the tools (the
  // planning phase); `approve` is what answers a gated call, and `auto` the
  // mode the turn runs in.
  const runUserTurn = async (content, { only = null, approveWith = approve, auto = isAuto() } = {}) => {
    messages.push({ role: 'user', content });
    ac = new AbortController();
    resetTools();
    term.working();
    // Interactive terminal only: a pipe has no one to type, and the REPL's
    // readline is the thing that reads. See src/steer.js.
    const steering = [];
    if (stdin.isTTY) {
      rl.steer((l) => {
        if (!isSteering(l)) return false;
        steering.push(l.trim());
        console.log(c.grey('  ↳ queued — sent after the current step'));
        return true;
      });
    }
    let completed = false;
    try {
      await runTurn({
        messages, model: config.model, signal: ac.signal, approve: approveWith, grant, readAccess, mcp, auto,
        only, steering,
        onSteer: (n) => console.log(c.grey(`  ↳ ${n === 1 ? 'your note' : `${n} notes`} sent to the model`)),
      });
      completed = true;
    } catch (e) {
      if (e.name === 'AbortError') messages.push({ role: 'assistant', content: '(interrupted)' });
      else {
        console.error(c.red(`\n  ${e.message}`));
        // Sent anyway: there is no reliable way to ask a model whether it can
        // see. If it cannot, the server's error is the answer, so say what it
        // probably means.
        if (messages.some(hasImage)) console.log(c.grey('  note: this conversation carries an image; if the model has no vision support, switch to one that does'));
      }
    } finally {
      ac = null;
      term.ready();
      persist();
      rl.steer(null);
      // The turn ended (or was interrupted) before a boundary took them: they
      // are the next prompts, in the order they were typed.
      for (const l of steering) rl.feed(l);
    }
    // The planning phase is followed by a question that guards the work, not
    // by a prompt; nothing is suggested there. Typed-ahead lines are the next prompts.
    if (completed && !only && !steering.length && !isAuto() && worthAsking(messages)) suggestNext();
    return completed;
  };

  // One short background request for the ghost text at the next prompt. Same
  // model, a small tool-less window of the recent conversation (the server does
  // not share its prompt cache with tool-less requests); the prompt cancels it
  // on the first keystroke.
  const suggestNext = () => {
    const signal = rl.suggestBegin();
    if (!signal) return;
    requestSuggestion({
      wire: forRequest(messages, isAuto()).map(forWire),
      model: config.model,
      preserveThinking: shouldPreserveThinking(),
      signal,
    }).then((text) => rl.suggestOffer(text, signal), () => {});
  };

  // The same reset as /clear. A new session id, so the next save cannot
  // overwrite the conversation that was just left behind (it was saved when its
  // last turn ended).
  const clearConversation = () => {
    messages.length = 1;
    config.lastUsed = 0;
    killAllJobs();
    session = { id: newSessionId(), createdAt: new Date().toISOString() };
  };

  // /plan: a turn that can only read, then the user's decision, then the work.
  const runPlan = async (task, sent) => {
    if (!task) { console.log(c.grey('  usage: /plan <task>')); return; }
    // Refuses everything and says nothing to the user: the tool set already
    // excludes what could ask, this is the second lock.
    const done = await runUserTurn(buildContent(planPrompt(task), sent), {
      only: PLAN_TOOLS, approveWith: async () => false, auto: false,
    });
    if (!done) return;
    const items = plan().map((i) => ({ ...i }));
    if (!items.length) {
      console.log(c.yellow('  the model recorded no plan (set_plan was not called); nothing to approve'));
      return;
    }
    console.log(`\n${c.bold('  plan')}\n${planText(items).split('\n').map((l) => `    ${l}`).join('\n')}\n`);
    if (!(stdin.isTTY && stdout.isTTY)) return;     // never prompt without a terminal
    term.approval();
    let a;
    planQuestion = true;
    try {
      a = await rl.question(c.yellow('  implement? [y] here, keeping this conversation  [c] clear context first  [n] cancel '), { fresh: true });
    } catch { settlePlanAnswer(term, 'cancel'); return; }
    finally { planQuestion = false; }
    const choice = parsePlanAnswer(a);
    settlePlanAnswer(term, choice);
    if (choice === 'cancel') { console.log(c.grey('  cancelled — nothing was changed')); return; }
    if (choice === 'clear') {
      clearConversation();
      console.log(c.grey('  conversation cleared — implementing from the plan alone'));
    }
    await runUserTurn(implementPrompt(task, items));
  };

  for (;;) {
    const status = statusLine({
      model: config.model,
      auto: autoApprove && isAuto(),
      yes: autoApprove,
      noThink: config.noThink,
      // Only news when the model could have had it and the user said no.
      noPreserve: config.templatePreservesThinking && !config.noThink && !config.preserveThinking,
      mcp: mcp?.routes.size ? [...mcp.servers.keys()].join(',') : null,
      steps: config.maxSteps,
      used: config.lastUsed,
      window: config.contextWindow,
    });

    let line;
    try { line = await rl.question(`\n${status}\n${c.cyan('›')} `); }
    catch { break; }                       // rl closed
    const input = line.trim();
    if (!input) continue;

    if (input === '/exit' || input === '/quit') { killAllJobs(); break; }
    if (input === '/help') { console.log(HELP); continue; }
    if (input.startsWith('/help ')) {
      const h = helpFor(input.slice(6));
      h.lines.forEach((l) => console.log(h.found ? `  ${l}` : c.red(`  ${l}`)));
      continue;
    }
    if (input === '/clear') {
      clearConversation();
      console.log(c.grey('  conversation cleared'));
      continue;
    }
    if (commandWord(input) === 'steps') {
      const raw = input.split(/\s+/)[1];
      if (raw !== undefined) {
        config.maxSteps = /^(0|off|none|inf|unlimited)$/i.test(raw) ? Infinity : Number(raw);
      }
      console.log(c.grey(`  step cap: ${Number.isFinite(config.maxSteps) ? config.maxSteps : 'unlimited'}`));
      continue;
    }
    if (input === '/auto') {
      if (APPROVAL === 'deny') {
        console.log(c.grey('  autonomous mode is off the table: --deny / denyUnapproved refuses every tool that needs approval'));
        continue;
      }
      const now = !isAuto();
      const primer = messages[0].content.slice((isAuto() ? SYSTEM_AUTO : SYSTEM).length);
      messages[0] = { role: 'system', content: (now ? SYSTEM_AUTO : SYSTEM) + primer };
      autoApprove = now;
      console.log(c.grey(`  autonomous mode ${now ? 'on — tools auto-approved, runs to completion' : 'off'}`));
      continue;
    }
    if (input === '/think') {
      config.noThink = !config.noThink;
      console.log(c.grey(`  reasoning ${config.noThink ? 'disabled (faster)' : 'enabled'}`));
      continue;
    }
    if (input === '/thinking') {
      config.showThinking = !config.showThinking;
      console.log(c.grey(`  thinking display ${config.showThinking ? 'on' : 'off'}`));
      continue;
    }
    if (input === '/agents') {
      if (!config.subagents) {
        console.log(c.grey('  delegation is off — drop --no-subagents / KRONK_SUBAGENTS=false'));
        continue;
      }
      console.log(c.grey('\n  the model delegates with the task tool — one task, its own context,'));
      console.log(c.grey('  and only its report comes back. You still approve its writes and commands.'));
      for (const [name, a] of Object.entries(AGENTS)) {
        console.log(`  ${c.green('●')} ${c.bold(name)} ${c.grey(`· ${a.tools.join(', ')}`)}`);
        console.log(c.grey(`      for ${a.use}`));
      }
      console.log(c.grey(`  default model: ${config.subagentModel ?? config.model} · `
        + `cap ${config.subagentSteps} steps per task`));
      console.log(c.grey('  a task can name a different served model itself, when the default is the wrong size for it\n'));
      continue;
    }
    if (input === '/theme' || input.startsWith('/theme ')) {
      // Everything prints through src/ui.js, which reads the palette per call,
      // so the next line drawn is already in the new one — nothing to redraw.
      const want = input.slice(6).trim().toLowerCase();
      const name = { d: 'dark', dark: 'dark', l: 'light', light: 'light' }[want];
      if (want && !name) { console.log(c.yellow('  /theme dark | /theme light')); continue; }
      if (name) useTheme({ name });
      console.log(c.grey(`  ${theme()} palette`));
      continue;
    }
    if (input === '/resume' || input.startsWith('/resume ')) {
      const found = listSessions().filter((x) => x.id !== session.id);
      const raw = input.slice(7).trim();
      if (!raw) {
        if (!found.length) { console.log(c.grey('  no other saved sessions for this directory')); continue; }
        listLines(found).forEach((l) => console.log(`  ${l}`));
        console.log(c.grey('  /resume <n> loads one, replacing this conversation'));
        continue;
      }
      const hit = /^\d+$/.test(raw) ? found[Number(raw) - 1] : findSession(process.cwd(), raw);
      if (!hit) { console.log(c.red(`  no session "${raw}" — /resume lists them`)); continue; }
      persist();
      loadSession(hit);
      continue;
    }
    if (input === '/models') { await showModels(); continue; }
    if (input === '/tasks' || input.startsWith('/tasks ')) {
      const raw = input.split(/\s+/)[1];
      // Printed, never pushed into `messages`. Reading what a sub-agent did
      // must not cost the window the delegation just saved.
      const lines = raw === undefined ? runLines() : transcriptLines(Number(raw));
      lines.forEach((l) => console.log(l));
      continue;
    }
    if (input === '/mcp') {
      if (!mcp || !mcp.routes.size) { console.log(c.grey('  no MCP servers attached — start with --mcp')); continue; }
      for (const [name, server] of mcp.servers) {
        console.log(c.green(`  ● ${name}`) + c.grey(` · ${server.tools.length} tools`));
        for (const t of server.tools) console.log(c.grey(`      ${name}__${t.name}`));
      }
      continue;
    }
    if (input === '/status') {
      statusReport({
        version: VERSION, baseUrl: config.baseUrl, model: config.model, config: configInfo,
        contextFile: ctx?.agentFile ?? null, hooks: config.hooks,
        toolNames: [...TOOLS, ...taskTools(0), ...(mcp?.toolDefs() ?? [])].map((t) => t.function.name),
        mcpRequested: Boolean(MCP_ON),
        mcpServers: mcp ? [...mcp.servers].map(([name, sv]) => ({ name, tools: sv.tools.length })) : [],
        mcpFailures: mcp?.failures ?? [],
        samplingOverride: config.samplingOverride,
        profiles: chatModels(servedIds).map((id) => ({ id, line: describeModel(id) })),
        unmatchedOverrides: unmatchedOverrides(servedIds),
      }).forEach((l) => console.log(c.grey(`  ${l}`)));
      continue;
    }
    if (input === '/compact') {
      if (messages.length < 2) { console.log(c.grey('  nothing to compact')); continue; }
      const sp = new AbortController();
      const res = await compact(messages, { model: config.model, signal: sp.signal, auto: isAuto() });
      if (res.failed) { console.log(c.red('  compaction produced nothing — conversation unchanged')); continue; }
      if (!res.skipped) messages.splice(0, messages.length, ...res.messages);
      console.log(report(res));
      persist();
      continue;
    }
    if (input === '/context') {
      // Count what the next request would actually carry, replayed reasoning
      // included — the history holds reasoning that is never sent, and a meter
      // that charged for it would read high for the whole session.
      // The tool schemas ride along on every request and the images are not in
      // the text at all, so both are added; otherwise this read far below the
      // status line, which shows what the server counted.
      const body = forRequest(messages, isAuto())
        .map((m) => `${m.reasoning_content ?? ''}${textOf(m.content)}`).join('\n');
      const defs = [...TOOLS, ...taskTools(0), ...(mcp?.toolDefs() ?? [])];
      const [messageTokens, toolTokens] = await Promise.all([
        tokenize(config.model, body), tokenize(config.model, JSON.stringify(defs))]);
      const images = messages.reduce((n, m) => n + (Array.isArray(m.content)
        ? m.content.filter((p) => p?.type === 'image_url').length : 0), 0) + pendingImages.length;
      contextLines({
        messageTokens, toolTokens, images, measured: config.lastUsed,
        window: config.contextWindow, native: config.nativeContext, messages: messages.length,
        reads: readGrantLines(), root: toolSession.root,
      }).forEach((l) => console.log(l));
      continue;
    }
    if (input.startsWith('/model ')) {
      const want = input.slice(7).trim();
      const all = await listModels();
      const hit = resolveModel(want, all);
      if (!hit) { console.log(c.red(`  no model matching "${want}"`)); continue; }
      await switchModel(hit);
      // Kronk may be serving something new since boot — a model pulled or
      // unloaded mid-session — so a task's own `model` enum is refreshed from
      // the same list this command just asked for, not left stale from boot.
      await withinBudget(refreshProfiles(all));
      setServedModels(chatModels(all));
      servedIds = all;
      console.log(c.green(`  switched to ${hit}`));
      console.log(c.grey(`  window ${config.contextWindow?.toLocaleString() ?? 'unknown'}`
        + ` · output cap ${config.maxTokens.toLocaleString()}`
        + `${config.maxTokensExplicit ? ' (yours)' : ' (from its profile)'}`));
      continue;
    }
    // Attaching still goes ahead: the user may know better than the model list.
    const warnIfBlind = async () => {
      if (await modelSeesImages(config.model) === false) warnNoVisionOnce(config.model, (l) => console.log(c.yellow(l)));
    };
    if (input === '/file') { console.log(c.grey('  usage: /file <path> — also works inside a sentence: in this /file "a b.png" what is it?')); continue; }
    // `/file` anywhere in the line, any number of times. A line that is only
    // one reference keeps its old meaning: attach, then wait for the question.
    let inlined = null;
    let inlineImages = [];
    const parsed = mentionsFile(input) ? await parseFileRefs(input, resolves) : null;
    // Typing a path after /file is the consent for it, wherever it lives. Only
    // here, once a reference is really being attached: the probe that guesses
    // where a reference ends must not open up every path it tries.
    const attach = async (arg) => {
      const r = await resolveFileArg(arg);
      consentFile(r.path);
      return r;
    };
    if (parsed && !parsed.refs.length) inlined = parsed.segments.map((s) => s.text).join('');
    else if (parsed && !isBareRef(parsed)) {
      const built = await buildFileMessage(parsed, { resolve: attach, load: loadImage, read: readFile });
      built.notes.forEach((n) => console.log(c.grey(`  ${n}`)));
      if (built.errors) {
        built.errors.forEach((e) => console.log(c.red(`  ${e}`)));
        console.log(c.grey('  nothing was sent; fix the path and retry. To type a literal /file, write \\/file'));
        continue;
      }
      built.contexts.forEach((body) => messages.push({ role: 'user', content: body }));
      inlined = built.text;
      inlineImages = built.images;
      if (inlineImages.length) await warnIfBlind();
    }
    if (parsed?.refs.length && isBareRef(parsed)) {
      try {
        const { path, note } = await attach(parsed.refs[0]);
        if (note) console.log(c.grey(`  ${note}`));
        const img = await loadImage(path, { optional: true });
        if (img) {
          pendingImages.push(img.part);
          await warnIfBlind();
          console.log(c.grey(`  attached ${path} (${img.mime}, ${img.bytes.toLocaleString()} bytes) — goes with your next message`));
          continue;
        }
        const raw = await readFile(path);
        if (classifyBytes(raw) !== 'text') {
          console.log(c.red(`  ${path} is binary and not a PNG, JPEG, WebP or GIF; not added`));
          continue;
        }
        const body = raw.toString('utf8');
        messages.push({ role: 'user', content: `Contents of ${path}:\n\n\`\`\`\n${body}\n\`\`\`` });
        console.log(c.grey(`  added ${path} (${body.length} bytes)`));
      } catch (e) { console.log(c.red(`  ${e.message}`)); }
      continue;
    }
    if (input === '/presets') {
      const lines = listPresets(presets);
      console.log(lines.length ? lines.map((l) => `  ${l}`).join('\n')
        : c.grey('  no presets — see the README, "Presets"'));
      continue;
    }
    // After every built-in, so a preset can never take a command's name.
    const expanded = inlined ?? resolveInvocation(input, presets);
    if (inlined === null && input.startsWith('/') && !startsWithPath(input) && expanded === null && parsePlanCommand(input) === null) { console.log(c.red(`  unknown command — /help`)); continue; }

    const sent = [...pendingImages.splice(0), ...inlineImages];
    const planTask = parsePlanCommand(inlined ?? input);
    if (planTask !== null) {
      await runPlan(planTask, sent);
      continue;
    }
    await runUserTurn(buildContent(expanded ?? input, sent));
  }

  rl.close();
  mcp?.close();
  await drainInterrupts();
  // Transcripts are disposable by construction; a session that ends tidily
  // takes its own with it. `sweep` at startup is what catches the ones a crash
  // left behind, because this line is exactly what a crash skips.
  cleanup();
  console.log(c.grey('  bye'));
}

main();
