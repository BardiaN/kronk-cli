import { spawn } from 'node:child_process';

// User-configured commands that run around a tool call. They are the user's own
// code, so they run through the user's shell with no sandbox, and they run only
// after the approval prompt has been answered: a hook can refuse a call but can
// never approve one.

const DEFAULT_TIMEOUT_S = 10;
const MAX_CAPTURE = 8_000;

/**
 * Turn the config file's `hooks` value into a list we can trust. A malformed
 * entry is dropped rather than thrown on: a typo in a config file must not stop
 * the program from starting, and `dropped` lets the caller say so once.
 */
export function parseHooks(raw) {
  const out = { pre: [], post: [], interrupt: [], dropped: 0 };
  if (!raw || typeof raw !== 'object') return out;
  for (const phase of ['pre', 'post', 'interrupt']) {
    const list = Array.isArray(raw[phase]) ? raw[phase] : [];
    for (const h of list) {
      let re = null;
      // `interrupt` hooks are not about a tool call, so `match` is ignored there.
      try { re = new RegExp(phase === 'interrupt' ? '' : h?.match ?? ''); } catch { /* counted below */ }
      if (!h || typeof h.command !== 'string' || !h.command.trim() || !re) { out.dropped++; continue; }
      const timeout = Number(h.timeout);
      out[phase].push({
        re,
        command: h.command,
        timeoutMs: (Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_S) * 1000,
        onFailure: h.onFailure === 'block' ? 'block' : 'allow',
      });
    }
  }
  return out;
}

/** The hooks of one phase whose `match` hits this tool name, in config order. */
export const matching = (hooks, phase, tool) => (hooks?.[phase] ?? []).filter((h) => h.re.test(tool));

const text = (s) => String(s ?? '').trim();

/**
 * What a finished hook means. Exit 0 continues; exit 2 is a deliberate verdict
 * from the hook; anything else (non-zero, killed, never started, timed out) is
 * the hook itself being broken, and `onFailure` decides what that costs.
 */
export function decide(run, onFailure = 'allow') {
  if (!run.timedOut && !run.error && run.code === 0) return { action: 'continue' };
  if (!run.timedOut && !run.error && run.code === 2) {
    return { action: 'block', message: text(run.stderr) || 'blocked by a hook with no message' };
  }
  const why = run.timedOut ? 'timed out'
    : run.error ? `could not start: ${run.error}`
    : `exited with code ${run.code ?? run.signal}`;
  const detail = text(run.stderr);
  return onFailure === 'block'
    ? { action: 'block', message: `hook ${why}${detail ? `: ${detail}` : ''}` }
    : { action: 'continue', warning: `hook ${why}` };
}

/** A tool name fit for an environment variable: a model can name anything, so cut it down. */
export const safeName = (name) => (typeof name === 'string' && name
  ? name.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 128) : null);

const hookEnv = (env, payload) => {
  const e = { ...env };
  if (payload.event) e.KRONK_EVENT = payload.event;
  const tool = safeName(payload.tool);
  if (tool) e.KRONK_TOOL = tool;
  else delete e.KRONK_TOOL;
  return e;
};

// Process groups of hooks that are still running. A hook the REPL does not wait
// for (interrupt) must not outlive the program, so exit kills what is left.
const live = new Set();
let exitHooked = false;
const killLive = () => {
  for (const pid of live) {
    try { process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  live.clear();
};

/** Run one hook command with `payload` as JSON on stdin. Never rejects. */
export function runHook(hook, payload, { env = process.env, cwd = process.cwd() } = {}) {
  return new Promise((done) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (r) => { if (!settled) { settled = true; clearTimeout(timer); live.delete(child?.pid); done({ stdout, stderr, ...r }); } };

    let child;
    try {
      child = spawn(hook.command, {
        shell: true, cwd, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
        env: hookEnv(env, payload),
      });
    } catch (e) { return done({ stdout, stderr, error: e.message }); }
    if (child.pid) {
      live.add(child.pid);
      if (!exitHooked) { exitHooked = true; process.on('exit', killLive); }
    }

    // Kill the whole group, not just the shell: a grandchild (`a | b`, `npx`)
    // would otherwise keep the pipes open and 'close' would never fire. The
    // timer also settles the promise itself, so nothing can hang past it.
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
      finish({ timedOut: true });
    }, hook.timeoutMs);
    const keep = (cur, d) => (cur.length < MAX_CAPTURE ? cur + d : cur);
    child.stdout.on('data', (d) => { stdout = keep(stdout, d); });
    child.stderr.on('data', (d) => { stderr = keep(stderr, d); });
    child.on('error', (e) => finish({ error: e.message }));
    // A hook that never reads stdin closes it early; that is its right.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
    child.on('close', (code, signal) => finish({ code, signal, timedOut }));
  });
}

/**
 * Run every matching pre-hook in order. The first to block ends the chain and
 * its message becomes the tool result. Returns `{ blocked, message, warnings }`.
 */
export async function runPre(hooks, tool, args, opts = {}) {
  const warnings = [];
  const payload = { tool, args, cwd: opts.cwd ?? process.cwd() };
  for (const h of matching(hooks, 'pre', tool)) {
    const d = decide(await runHook(h, payload, opts), h.onFailure);
    if (d.warning) warnings.push(d.warning);
    if (d.action === 'block') return { blocked: true, message: d.message, warnings };
  }
  return { blocked: false, warnings };
}

/**
 * Run every matching post-hook. Output is dropped unless a hook exits 2, in
 * which case its stderr is collected into `note` for the caller to append to
 * the result. A post-hook cannot undo the call, so `onFailure` does not apply.
 */
export async function runPost(hooks, tool, args, result, opts = {}) {
  const warnings = [];
  const notes = [];
  const payload = { tool, args, cwd: opts.cwd ?? process.cwd(), result, ok: !String(result).startsWith('error:') };
  for (const h of matching(hooks, 'post', tool)) {
    const run = await runHook(h, payload, opts);
    const d = decide(run, 'allow');
    if (d.action === 'block') notes.push(d.message);
    else if (d.warning) warnings.push(d.warning);
  }
  return { note: notes.length ? `[hook] ${notes.join('\n[hook] ')}` : '', warnings };
}

// The tool calls running right now, outermost first (a `task` call holds its
// sub-agent's calls inside it). Only the interrupt hook reads this.
const running = [];

/** Mark a tool call as running; call the returned function when it ends. A name the model invented (not in `known`) is not recorded. */
export function trackTool(name, known) {
  if (!known?.has(name)) return () => {};
  running.push(name);
  return () => { const i = running.lastIndexOf(name); if (i >= 0) running.splice(i, 1); };
}

/** The tool the user is waiting on, or null between tools. Forget stale marks at a turn's start. */
export const toolInFlight = () => running[0] ?? null;
export const resetTools = () => { running.length = 0; };

const pending = new Set();

/**
 * Tell every `interrupt` hook the user stopped a turn. A notification: the exit
 * code changes nothing and the returned promise never rejects, so the caller
 * can ignore it and go back to the prompt. Each hook is bounded by its own
 * timeout (the whole process group is killed). Call it once per user
 * interrupt, from the top level only: sub-agents share the turn's signal and
 * never fire it themselves.
 */
export function runInterrupt(hooks, { tool = null, model = null } = {}, opts = {}) {
  const list = hooks?.interrupt ?? [];
  if (!list.length) return Promise.resolve();
  const payload = { event: 'interrupt', cwd: opts.cwd ?? process.cwd(), model, tool };
  const p = Promise.all(list.map((h) => runHook(h, payload, opts))).then(() => {}, () => {});
  pending.add(p);
  p.then(() => pending.delete(p));
  return p;
}

/** Resolves once any interrupt hooks still running have finished or timed out. */
export const drainInterrupts = () => Promise.all([...pending]).then(() => {});
