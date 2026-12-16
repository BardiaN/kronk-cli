import { ansi } from './theme.js';
import { graphemeWidths } from './suggest.js';

/**
 * Each colour resolves its escape when it is called, not when this module is
 * loaded: the background is only known after the terminal has been asked, and
 * that answer arrives after the first import. See src/theme.js.
 */
const wrap = (name) => (s) => {
  const code = ansi(name);
  return code ? `\x1b[${code}m${s}\x1b[0m` : s;
};

export const c = {
  dim: wrap('dim'),
  bold: wrap('bold'),
  italic: wrap('italic'),
  strike: wrap('strike'),
  red: wrap('red'),
  green: wrap('green'),
  yellow: wrap('yellow'),
  blue: wrap('blue'),
  magenta: wrap('magenta'),
  cyan: wrap('cyan'),
  grey: wrap('grey'),
};

/** `{current, latest, hint}` when a newer release exists; `{current, hint}` when only the route is known (see src/update.js). */
const fmtCliUpdate = (u) => (u.latest
  ? `kronk-cli ${u.current} → ${u.latest} · run: ${u.hint}`
  : `kronk-cli ${u.current} · ${u.hint}`);

/**
 * `update` is optional and, when there is nothing to report, this renders
 * exactly what it always has — a session with no news prints no extra line.
 * See src/update.js for how `update.cli` is decided; this function only lays
 * it out.
 */
export const banner = (model, url, update) => [
  '',
  `${c.cyan('  ██ kronk-cli')}  ${c.grey('· local agent, no network')}`,
  `  ${c.grey('model')}  ${c.bold(model)}`,
  `  ${c.grey('server')} ${url}`,
  ...(update?.cli ? [`  ${c.grey('update')}  ${fmtCliUpdate(update.cli)}`] : []),
  `  ${c.grey('/help for commands · Ctrl-C to interrupt · /exit to quit')}`,
  '',
].join('\n');

const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));

/** `4.2s` under a minute, `1m4s` above it. */
export const elapsed = (ms) => (ms < 60000
  ? `${(ms / 1000).toFixed(1)}s`
  : `${Math.floor(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s`);

/** `18k/131k 14% ▓▓░░░░░░░░` — how full the window is after this turn. */
export function fmtContext(used, window) {
  if (!window || !used) return '';
  const pct = used / window;
  const filled = Math.min(10, Math.round(pct * 10));
  const bar = '▓'.repeat(filled) + '░'.repeat(10 - filled);
  const label = `${k(used)}/${k(window)} ${Math.round(pct * 100)}% ${bar}`;
  if (pct >= 0.9) return c.red(label);
  if (pct >= 0.7) return c.yellow(label);
  return c.grey(label);
}

/** A rough per-image cost for the `/context` estimate; the server does not say before the request. */
export const IMAGE_TOKENS_ESTIMATE = 768;

/**
 * The lines `/context` prints. The estimate counts everything a request
 * carries: the messages (system prompt included), the tool schemas and the
 * images. `measured` is what the server reported for the last request, which is
 * the number the status line shows, so the two can be compared. Pure: the
 * caller tokenizes.
 */
export function contextLines({ messageTokens, toolTokens, images = 0, measured = 0, window, native, messages, reads = [], root }) {
  const imageTokens = images * IMAGE_TOKENS_ESTIMATE;
  const est = messageTokens + toolTokens + imageTokens;
  const parts = [`messages and system prompt ${k(messageTokens)}`, `tool schemas ${k(toolTokens)}`];
  if (images) parts.push(`${images} image${images === 1 ? '' : 's'} ~${k(imageTokens)} (a guess)`);
  const lines = [`  ${fmtContext(est, window) || c.grey('unknown')} ${c.grey('estimate')}`, c.grey(`    ${parts.join(' + ')}`)];
  if (measured) {
    lines.push(`  ${fmtContext(measured, window) || c.grey(String(measured))} ${c.grey('measured by the server on the last request (the status line)')}`);
  }
  lines.push(c.grey(`  window: ${window?.toLocaleString() ?? '?'} tokens`
    + (native ? ` · model supports up to ${native.toLocaleString()}` : '')));
  lines.push(c.grey(`  messages: ${messages}`));
  // Not context at all, but the place the user looks to learn what the model
  // may read beyond the launch folder, so it is listed here rather than hidden.
  if (reads.length) {
    lines.push(c.grey(`  readable outside ${root ?? 'the launch folder'} this session (until you exit):`));
    for (const r of reads) lines.push(c.grey(`    ${r}`));
  }
  return lines;
}

export function fmtUsage(u, window) {
  if (!u) return '';
  const bits = [`${u.prompt_tokens ?? 0}→${u.completion_tokens ?? 0} tok`];
  if (u.tokens_per_second) bits.push(`${u.tokens_per_second.toFixed(1)} tok/s`);
  if (u.time_to_first_token_ms) bits.push(`ttft ${Math.round(u.time_to_first_token_ms)}ms`);
  const cached = u.prompt_tokens_details?.cached_tokens;
  if (cached) bits.push(`${cached} cached`);
  const reasoning = u.completion_tokens_details?.reasoning_tokens;
  if (reasoning) bits.push(`${reasoning} thinking`);
  const ctx = fmtContext((u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0), window);
  return `${c.grey(`  ${bits.join(' · ')}`)}${ctx ? `  ${ctx}` : ''}`;
}

/**
 * The line that sits directly above the prompt: what mode you are in, what is
 * attached, and how full the window is. Rendered fresh before every prompt so
 * it always reflects the current state rather than the state at startup.
 */
export function statusLine({ model, auto, yes, noThink, noPreserve, mcp, steps, used, window }) {
  const bits = [];
  bits.push(c.grey(model.split('/').pop()));
  if (auto) bits.push(c.magenta('auto'));
  else if (yes) bits.push(c.yellow('yes'));
  if (noThink) bits.push(c.grey('no-think'));
  if (noPreserve) bits.push(c.grey('no-preserve'));
  if (mcp) bits.push(c.cyan(`mcp ${mcp}`));
  if (Number.isFinite(steps)) bits.push(c.grey(`steps ${steps}`));
  const ctx = fmtContext(used, window);
  if (ctx) bits.push(ctx);
  return `${c.grey('⏵')} ${bits.join(c.grey(' · '))}`;
}

/**
 * Cut `text` to at most `cols` display columns so a redrawn line never wraps
 * (a wrapped line leaves rows that `\r` plus clear-line cannot reach). ANSI
 * escapes take no width and are never split; wide and pictographic characters
 * count 2, combining marks 0. If anything was cut, `…` ends the line and open
 * styling is reset. Pure.
 */
export function fitColumns(text, cols) {
  if (!(cols >= 1)) return '';
  const toks = []; // { s, w } in order; escapes have w 0 and are never split
  let used = 0;
  let styled = false;
  // eslint-disable-next-line no-control-regex -- matching escapes is the point
  for (const part of String(text).split(/(\x1b\[[0-9;?]*[ -/]*[@-~])/)) {
    if (part.startsWith('\x1b[')) { toks.push({ s: part, w: 0 }); styled = true; continue; }
    for (const { segment, w } of graphemeWidths(part) ?? [...part].map((segment) => ({ segment, w: 1 }))) {
      toks.push({ s: segment, w });
      used += w;
    }
  }
  if (used <= cols) return toks.map((t) => t.s).join('');
  // Keep what fits in cols - 1 columns, then the ellipsis.
  let out = '';
  let room = cols - 1;
  for (const { s, w } of toks) {
    if (w > room) break;
    out += s; room -= w;
  }
  return `${out}…${styled ? '\x1b[0m' : ''}`;
}

/** A command's trailing output as one safe line: no escapes, tabs or control characters. */
export function plainTail(s) {
  return String(s)
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b./g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ');
}

/**
 * Live progress for a running command: elapsed time, line count, and the last
 * line it printed. Redraws in place so a long build shows movement instead of
 * looking like a hang.
 */
export function liveLine() {
  if (!process.stdout.isTTY) {
    let warned = false;
    return {
      update({ seconds }) {
        if (!warned && seconds > 10) { warned = true; process.stdout.write(c.grey('    …running\n')); }
      },
      done() {},
    };
  }
  const frames = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'];
  let i = 0;
  let last = { seconds: 0, lines: 0, kept: 0, capped: false, lastLine: '' };
  const draw = () => {
    const { seconds, lines, kept, capped, lastLine, window } = last;
    const parts = [`${seconds.toFixed(0)}s`, `${lines.toLocaleString()} lines`];

    // What this output will actually cost the conversation, live. ~4 chars per
    // token is rough but the point is the order of magnitude, not the digit.
    if (kept && window) {
      const tok = Math.ceil(kept / 4);
      const pct = Math.round((tok / window) * 100);
      parts.push(`→${k(tok)} ctx ${pct}%${capped ? ' capped' : ''}`);
    }
    const head = `    ${c.cyan(frames[i++ % frames.length])} ${c.grey(parts.join(' · '))}`;
    const tail = lastLine ? `  ${c.grey(plainTail(lastLine))}` : '';
    // Re-read the width every frame: the window can be resized mid-command.
    const cols = (process.stdout.columns || 80) - 1;
    process.stdout.write(`\r${fitColumns(head + tail, cols)}\x1b[K`);
  };
  const timer = setInterval(() => { last.seconds += 0.12; draw(); }, 120);
  return {
    update(info) { last = { ...last, ...info }; draw(); },
    done() { clearInterval(timer); process.stdout.write('\r\x1b[K'); },
  };
}

/**
 * Render a failed tool result for the screen: the first line whole (however
 * long), the rest indented four spaces and capped, so one runaway command
 * cannot scroll the actionable part — the `stderr:` block — off the top of
 * the terminal. Pure: `src/agent.js` prints whatever comes back. The model's
 * own copy in `messages` is never touched; only the screen is bounded.
 */
export function toolResultLines(result, { maxLines = 20, maxWidth = 200 } = {}) {
  const [first, ...rest] = result.split('\n');
  const lines = [c.red(`  ✗ ${first}`)];

  const shown = rest.slice(0, maxLines);
  for (const line of shown) {
    const body = line.length > maxWidth ? `${line.slice(0, maxWidth)}…` : line;
    lines.push(c.grey(`    ${body}`));
  }

  const hidden = rest.length - shown.length;
  if (hidden > 0) {
    const noun = hidden === 1 ? 'line' : 'lines';
    lines.push(c.grey(`    …${hidden} more ${noun} (the model received all of it)`));
  }

  return lines;
}

/** A one-line spinner that does not fight with streamed output. */
export function spinner(label) {
  if (!process.stdout.isTTY) return { stop() {} };
  const frames = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'];
  let i = 0;
  const t = setInterval(() => {
    process.stdout.write(`\r${c.cyan(frames[i++ % frames.length])} ${c.grey(label)}\x1b[K`);
  }, 80);
  return {
    stop() { clearInterval(t); process.stdout.write('\r\x1b[K'); },
  };
}
