import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { parseHooks } from './hooks.js';

// KRONK_CONFIG exists so tests never touch the real file. Everything here is
// read at module load, so a test that sets it must `await import()` rather than
// use a static import — a static one is hoisted and runs before the assignment.
const RC = process.env.KRONK_CONFIG ?? join(homedir(), '.kronk-cli.json');
const MODEL_CONFIG = join(homedir(), '.kronk', 'models', 'model_config.yaml');

/** Keep what a hand-edited `models` entry may carry, and drop the rest. */
export function cleanOverrides(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, o] of Object.entries(raw)) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
    const e = {};
    if (Array.isArray(o.tags)) {
      e.tags = [...new Set(o.tags.filter((t) => typeof t === 'string').map((t) => t.trim()).filter(Boolean))].slice(0, 12);
    }
    if (typeof o.note === 'string' && o.note.trim()) e.note = o.note.trim().slice(0, 160);
    out[id] = e;
  }
  return out;
}

/** Problems found while reading the config file, printed once at startup. */
export const configProblems = [];

/** What became of the config file, for `/status`: its path, whether it parsed, and its top-level keys. */
export const configInfo = { path: RC, state: 'missing', keys: [] };

function fileConfig() {
  let text;
  try { text = readFileSync(RC, 'utf8'); }
  catch (e) {
    // No file is the normal state of a fresh install; anything else is not.
    if (e.code !== 'ENOENT') configInfo.state = 'unreadable';
    if (e.code !== 'ENOENT') configProblems.push(`could not read ${RC} (${e.message}). Nothing from it is active.`);
    return {};
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      configInfo.state = 'ok';
      configInfo.keys = Object.keys(parsed);
      return parsed;
    }
    configInfo.state = 'invalid';
    configProblems.push(`${RC} must hold a JSON object. Nothing from it is active: hooks, presets and settings use their defaults.`);
  } catch (e) {
    configInfo.state = 'invalid';
    configProblems.push(`${RC} is not valid JSON (${e.message}). Hooks, presets and settings from it are NOT active; defaults are used. Fix the file and restart.`);
  }
  return {};
}

const file = fileConfig();

/** Only ever used when neither the user nor the model's profile has a number. */
export const DEFAULT_MAX_TOKENS = 8192;

const maxTokensRaw = process.env.KRONK_MAX_TOKENS ?? file.maxTokens;

/** Used when nothing is passed on the command line or in the environment. */
export const DEFAULT_MODEL = 'unsloth/Qwen3.6-35B-A3B-UD-Q4_K_M/AGENT';

// Three states, not a boolean: unset means "no opinion, let src/reasoning.js
// pick the autonomous-only default"; set means "override it, in either
// direction". Collapsing unset into `true` or `false` here would make that
// distinction impossible to recover downstream.
const fileReplayReasoning = file.replayReasoning === undefined ? undefined : String(file.replayReasoning);
const replayReasoningRaw = process.env.KRONK_REPLAY_REASONING ?? fileReplayReasoning;

export const config = {
  baseUrl: process.env.KRONK_URL   ?? file.baseUrl ?? 'http://localhost:11435/v1',
  token:   process.env.KRONK_TOKEN ?? file.token   ?? 'kronk',
  model:   process.env.KRONK_MODEL ?? file.model   ?? null,   // null → DEFAULT_MODEL, then auto-pick
  maxTokens: Number(maxTokensRaw ?? DEFAULT_MAX_TOKENS),
  // Whether the number above is the user's answer or ours. When it is ours,
  // boot replaces it with whatever the chosen model's own /AGENT profile
  // allows — see applyLimits. Without this flag there is no way to tell a
  // deliberate 8192 from the default one, and the profile would silently
  // overrule a number the user typed.
  maxTokensExplicit: maxTokensRaw !== undefined,
  // Unlimited by default — a run stops when the model is done or you press Ctrl-C.
  // Set --steps / KRONK_MAX_STEPS to opt into a cap.
  maxSteps: Number(process.env.KRONK_MAX_STEPS ?? file.maxSteps ?? Infinity),
  showThinking: (process.env.KRONK_THINKING ?? String(file.showThinking ?? 'true')) !== 'false',
  // Refuse every call that would show an approval prompt, and tell the model
  // so — see src/approval.js. A default, not a flag: an explicit --yes/--auto
  // overrides it for that run.
  denyUnapproved: ['1', 'true'].includes(process.env.KRONK_DENY_UNAPPROVED ?? String(file.denyUnapproved ?? '')),
  noThink: (process.env.KRONK_NO_THINK ?? String(file.noThink ?? '')) === '1',
  // The chat template drops earlier <think> blocks once a newer user message
  // arrives, which rewrites the prefix and throws the whole session cache away.
  // Pinning them costs the tokens the blocks occupy and saves the re-prefill.
  preserveThinking:
    (process.env.KRONK_PRESERVE_THINKING ?? String(file.preserveThinking ?? 'true')) !== 'false',
  // Send the current task's own reasoning back with each tool-loop step, so
  // the model does not re-derive its plan from tool output alone every time.
  // Earlier turns are dropped at the boundary the template already uses —
  // src/reasoning.js has the full argument, including why the *default* for
  // this is computed there from `auto`, not here as a plain boolean.
  // `undefined` here means "no override": src/reasoning.js decides. `true`
  // or `false` here forces the answer regardless of autonomous vs. REPL.
  replayReasoning: replayReasoningRaw === undefined ? undefined : replayReasoningRaw !== 'false',
  // Kronk admits a model on its first inference request, not at server start.
  // Pay that cold load at boot rather than on the first typed prompt.
  warm: (process.env.KRONK_WARM ?? String(file.warm ?? 'true')) !== 'false',
  // 'auto' asks the terminal what colour its background is; 'dark' or 'light'
  // pins the palette when it answers wrong or cannot answer at all. See
  // src/theme.js — the value is only ever read there.
  theme: process.env.KRONK_THEME ?? file.theme ?? 'auto',
  autoCompact: (process.env.KRONK_AUTO_COMPACT ?? String(file.autoCompact ?? 'true')) !== 'false',
  compactAt: Number(process.env.KRONK_COMPACT_AT ?? file.compactAt ?? 0.85),
  // Large tool output is summarized in a throwaway context so the raw text
  // never enters the conversation. Set KRONK_DISTILL=false to keep it whole.
  distill: (process.env.KRONK_DISTILL ?? String(file.distill ?? 'true')) !== 'false',
  distillAt: Number(process.env.KRONK_DISTILL_AT ?? file.distillAt ?? 8000),
  // A file the model asked for is read to be quoted or edited, so it is held
  // to a much higher bar than command output. Just under the 30,000-character
  // cap on any single result, so a clipped read can still be distilled.
  distillReadAt: Number(process.env.KRONK_DISTILL_READ_AT ?? file.distillReadAt ?? 28000),
  // Delegation. A sub-agent runs one task in a context of its own and hands
  // back only its report, so what it read never enters this conversation —
  // src/subagent.js has the argument. The step cap is finite where the main
  // one is not: nobody is watching a sub-agent, and its report is worth less
  // than the window it would spend earning it.
  subagents: (process.env.KRONK_SUBAGENTS ?? String(file.subagents ?? 'true')) !== 'false',
  // The default model for a task that names none. A task's own `model`
  // argument, when it has one, wins over this — see the `task` tool in
  // src/subagent.js. Either way, the chosen model's window and output cap
  // are resolved per model, not stored here: src/subagent.js keeps its own
  // cache, because which limits apply now depends on the task, not the
  // session.
  subagentModel: process.env.KRONK_SUBAGENT_MODEL ?? file.subagentModel ?? null,
  subagentSteps: Number(process.env.KRONK_SUBAGENT_STEPS ?? file.subagentSteps ?? 40),
  // Each sub-agent run is written to a file as it goes, so `/tasks` can show
  // what a delegated task actually did — see src/tasklog.js. It costs a few
  // small files under the temp dir and nothing in the window: a transcript is
  // never read back into a conversation, only printed.
  taskLog: (process.env.KRONK_TASK_LOG ?? String(file.taskLog ?? 'true')) !== 'false',
  // Same reason as modelConfigPath: so tests never go near the real one.
  taskLogDir: process.env.KRONK_TASK_LOG_DIR ?? file.taskLogDir ?? null,
  // Where `kronk-cli rescue` keeps its job records — src/rescueStore.js.
  // Deliberately not taskLogDir: that directory's lifetime is owned by
  // src/tasklog.js's sweep() and cleanup(), and a rescue record has to
  // survive both, so it lives somewhere neither of them has ever heard of.
  rescueDir: process.env.KRONK_RESCUE_DIR ?? file.rescueDir ?? null,
  // Per-model overrides of the derived profile — `{ "<id>": { tags, note } }`,
  // see src/profiles.js. Anything malformed is dropped, not thrown on.
  models: cleanOverrides(file.models),
  // Where measured model speed is kept — src/speed.js.
  speedDir: process.env.KRONK_SPEED_DIR ?? file.speedDir ?? null,
  // Where REPL sessions are saved for --resume — src/session.js.
  sessionDir: process.env.KRONK_SESSION_DIR ?? file.sessionDir ?? null,
  // Kronk's per-model runtime settings. `setup` is the only thing that writes
  // it; the override exists so tests never go near the real one.
  modelConfigPath: process.env.KRONK_MODEL_CONFIG ?? file.modelConfigPath ?? MODEL_CONFIG,
  // The startup banner's "a newer kronk-cli exists" line asks the package
  // manager that installed this copy, never the network directly — see
  // src/update.js. Off entirely for anyone who wants a program that runs no
  // subprocess it was not asked to run.
  updateCheck: (process.env.KRONK_UPDATE_CHECK ?? String(file.updateCheck ?? 'true')) !== 'false',
  // Same reason as modelConfigPath and taskLogDir: so tests never touch the
  // real one, and a cold machine's first run does not have to guess where to
  // put it.
  updateCacheFile: process.env.KRONK_UPDATE_CACHE ?? file.updateCacheFile
    ?? join(homedir(), '.kronk-cli-update-cache.json'),
  // Paths a previous session granted read-only to the sandbox, via `always` at
  // the credential prompt. Read-only is the whole point: KRONK_SANDBOX_ALLOW
  // grants writes as well, and these are credential stores.
  sandboxReadable: (Array.isArray(file.sandboxReadable) ? file.sandboxReadable : [])
    .filter((p) => typeof p === 'string' && p.trim())
    .map((p) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p)),
  // Named prompts, `/<name>` in the REPL — validated and merged with the
  // prompt directories in src/presets.js.
  presets: file.presets ?? null,
  // Window title, tab progress and a bell on long turns — src/termstatus.js.
  // `KRONK_TERM_STATUS=0` or `false` turns it off, as does `termStatus: false`.
  termStatus: !/^(0|false|off)$/i.test(process.env.KRONK_TERM_STATUS ?? String(file.termStatus ?? 'true')),
  termBellSeconds: Number(process.env.KRONK_TERM_BELL_AFTER ?? file.termBellSeconds ?? 10),
  // Ghost-text prediction of the next message at the REPL prompt, one short
  // background request after each turn — src/suggest.js. `KRONK_SUGGEST=0` or
  // `false`, or `"suggest": false`, turns it off.
  suggest: !/^(0|false|off)$/i.test(process.env.KRONK_SUGGEST ?? String(file.suggest ?? 'true')),
  // User commands run before and after a tool call — src/hooks.js. Config
  // file only: a command line in an environment variable is too easy to
  // inherit by accident into a shell that was never meant to run it.
  hooks: parseHooks(file.hooks),
  lastUsed: 0,
  // The startup scan of the working directory, kept so a sub-agent starts
  // knowing what the project is instead of spending its first two steps on it.
  projectPrimer: null,
  contextWindow: null,   // filled in at boot from the chosen model's profile
  nativeContext: null,
  templatePreservesThinking: false,   // filled in at boot from the model's template
  samplingOverride: null,   // filled in at boot: params where the profile overrides the model's own
  rcPath: RC,
};

/**
 * Point the session's limits at one model's profile.
 *
 * Every one of these was resolved once at boot and then treated as a property
 * of the program rather than of the model, so `/model` could move the session
 * to a 32k model while compaction still aimed at 131k and `preserve_thinking`
 * was still sent to a template that does not declare it. They are properties
 * of whichever model is selected now.
 */
export function applyLimits({
  configured, native, preserveThinking, samplingDiff, maxTokens,
} = {}) {
  config.contextWindow = configured ?? null;
  config.nativeContext = native ?? null;
  config.templatePreservesThinking = Boolean(preserveThinking);
  config.samplingOverride = samplingDiff ?? null;
  if (!config.maxTokensExplicit) config.maxTokens = maxTokens ?? DEFAULT_MAX_TOKENS;
  return config;
}

/**
 * Whether this request should pin the earlier think blocks: the user wants it,
 * the model's template declares the parameter, and reasoning is on at all —
 * with `--no-think` there is nothing to preserve. Read per request, because
 * `/think` flips `noThink` in the middle of a session.
 */
export const shouldPreserveThinking = () =>
  config.preserveThinking && config.templatePreservesThinking && !config.noThink;

/**
 * File contents and command output leave this process in request bodies, which
 * is the whole job. Over loopback that is fine. Pointed at a remote host over
 * plain HTTP it is not, so say so once rather than letting it pass silently.
 */
export function warnIfInsecure(warn = console.error) {
  let url;
  try { url = new URL(config.baseUrl); } catch { return false; }

  const local = ['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(url.hostname)
    || url.hostname.endsWith('.local')
    || url.hostname === 'host.docker.internal';

  if (url.protocol === 'https:' || local) return false;

  warn(`  warning: ${config.baseUrl} is remote and unencrypted.`);
  warn('  File contents and command output will cross the network in clear text.');
  warn('  Use https, or an SSH tunnel to keep the endpoint on localhost.');
  return true;
}

/** Print what was wrong with the config file, once, at startup. */
export function warnConfigProblems(warn = console.error) {
  const problems = [...configProblems];
  const dropped = config.hooks?.dropped ?? 0;
  if (dropped) {
    problems.push(`${dropped} hook ${dropped === 1 ? 'entry' : 'entries'} in ${RC} ignored: each needs a non-empty "command" string and a "match" that is a valid regular expression.`);
  }
  for (const p of problems) warn(`  warning: ${p}`);
  return problems.length;
}

export const headers = () => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${config.token}`,
});
