/**
 * A suggested next message, shown as ghost text after the empty prompt.
 *
 * After a turn finishes, one short request goes to the model already in use,
 * carrying the conversation and an instruction to predict what the user will
 * type next. The answer is shown dim after the cursor; Tab on the empty line
 * puts it into the line, and the user still presses Enter. It is never sent on
 * its own, never offered at a question that guards something (`fresh`), and
 * any other keystroke throws it away and cancels the request.
 *
 * The request and the text handling are pure functions. The ghost itself is a
 * small controller over a readline interface: readline has no ghost-text API,
 * so it writes the dim text, moves the cursor back, and erases it on the first
 * keypress. Its listener is *prepended* on stdin so the erase happens before
 * readline echoes the key; otherwise the typed character would land on top of
 * the ghost and leave the rest of it behind.
 */
import { streamChat } from './client.js';
import { cleanItemText } from './plan.js';
import { mentionsFile } from './fileref.js';

/** Longest suggestion kept, in characters. */
export const MAX_CHARS = 160;
/** Most recent messages, and most characters in all, that the request carries. */
export const MAX_CONTEXT_MESSAGES = 8;
export const MAX_CONTEXT_CHARS = 6000;
/** Output cap for the request: about 20 words. */
export const MAX_TOKENS = 40;
/** A suggestion that takes longer than this is not worth waiting for. */
export const TIMEOUT_MS = 20000;

export const INSTRUCTION = [
  'Predict the single most likely next message the user will type to you, given the conversation above.',
  'Reply with that message only: one line, at most 20 words, plain text, written as the user would write it.',
  'No quotation marks, no markdown, no explanation. If you cannot tell, reply with nothing.',
].join(' ');

/**
 * The model's reply made safe to draw and to put in the input line: control
 * characters and ANSI sequences gone, one line, no wrapping quotes, capped.
 * Empty when nothing usable is left. A reply that mentions a slash command or
 * a `/file` reference anywhere is dropped: accepted and Entered it would run a
 * command, or read a file outside the launch folder, that the user never typed.
 */
export function cleanSuggestion(raw, max = MAX_CHARS) {
  let s = String(raw ?? '').trim().split(/\r?\n/).find((l) => l.trim()) ?? '';
  s = cleanItemText(s).replace(/^(["'`“‘])(.*)(["'`”’])$/, '$2').trim();
  if (s.length > max) s = `${s.slice(0, max - 1).trimEnd()}…`;
  if (!s || mentionsFile(s) || mentionsCommand(s)) return '';
  return s;
}

/** A slash at the start or after whitespace (`/auto`, `then /exit`, `\\/file`): anything the REPL could act on. */
const mentionsCommand = (s) => /(^|\s)\\?\/\S/.test(s);

const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join(' ') : '');

/**
 * The request's messages: the last few user and assistant turns as plain text
 * inside one user message (no system prompt, no tool calls or results, each
 * cut and the total capped), then the instruction. Kronk renders a different
 * prompt when tools are absent or `tool_choice` is `none`, so nothing here can
 * reuse the real turn's cache; what keeps the background request cheap on a
 * long conversation is that it stays small.
 */
export function suggestMessages(wire, { maxMessages = MAX_CONTEXT_MESSAGES, maxChars = MAX_CONTEXT_CHARS } = {}) {
  const turns = [];
  let budget = maxChars;
  for (let i = wire.length - 1; i >= 0 && turns.length < maxMessages && budget > 0; i -= 1) {
    const m = wire[i];
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    let t = textOf(m.content).trim();
    if (!t) continue;
    if (t.length > budget) t = `…${t.slice(t.length - budget)}`;
    budget -= t.length;
    turns.unshift(`${m.role === 'user' ? 'User' : 'Assistant'}: ${t}`);
  }
  return [{ role: 'user', content: `Recent conversation:\n\n${turns.join('\n\n')}\n\n${INSTRUCTION}` }];
}

/**
 * Whether there is anything worth asking about: a user message, and an
 * assistant message that finished the turn (not an interruption note).
 */
export function worthAsking(messages) {
  const last = messages[messages.length - 1];
  return Boolean(last && last.role === 'assistant' && !last.tool_calls?.length
    && typeof last.content === 'string' && last.content.trim()
    && !/^\(.*\)$/.test(last.content.trim())
    && messages.some((m) => m.role === 'user'));
}

/**
 * Ask for a suggestion. Resolves to the cleaned text, or '' for anything that
 * went wrong: a failed request, a timeout, an abort, an empty reply. The
 * caller never needs a catch. `stream` is injectable for tests.
 *
 * No tool definitions are sent: the server renders a different prompt for
 * `tool_choice: none`, so the turn's cache is not reused either way, and a
 * request without tools is the shorter one.
 */
export async function requestSuggestion({
  wire, model, signal, preserveThinking = false, timeoutMs = TIMEOUT_MS, stream = streamChat,
}) {
  const ac = new AbortController();
  const stop = () => ac.abort();
  if (signal?.aborted) return '';
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, timeoutMs);
  let text = '';
  try {
    for await (const ev of stream({
      model,
      messages: suggestMessages(wire),
      signal: ac.signal,
      maxTokens: MAX_TOKENS,
      noThink: true,
      preserveThinking,
    })) {
      if (ev.type === 'text') text += ev.value;
      if (text.length > MAX_CHARS * 2) break;
    }
  } catch { return ''; }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    ac.abort();                       // ends the stream if the loop broke early
  }
  return signal?.aborted ? '' : cleanSuggestion(text);
}

/** Whether a ghost may be drawn right now. */
export function ghostVisible({ text, line, fresh, enabled = true }) {
  return Boolean(enabled && text && !fresh && line === '');
}

const SAVE = '\x1b7';
const RESTORE = '\x1b8';
const ERASE = '\x1b[K';
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;
const PICTO = /\p{Extended_Pictographic}/u;
const MARK = /^[\p{Mn}\p{Me}\p{Cf}]+$/u;
const segmenter = typeof Intl?.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/**
 * Terminal columns each grapheme of `text` takes, or null when that cannot be
 * known safely (no segmenter, a control character). Wide, fullwidth and
 * pictographic characters count 2 (the safe over-estimate), combining marks 0.
 */
export function graphemeWidths(text) {
  if (!segmenter) return null;
  const out = [];
  for (const { segment } of segmenter.segment(text)) {
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f-\x9f]/.test(segment)) return null;
    if (MARK.test(segment)) out.push({ segment, w: 0 });
    else out.push({ segment, w: WIDE.test(segment) || PICTO.test(segment) ? 2 : 1 });
  }
  return out;
}

/** Display width in columns, or null if unknown. */
export function displayWidth(text) {
  const g = graphemeWidths(text);
  return g && g.reduce((n, x) => n + x.w, 0);
}

/** The text as drawn: cut to `room` columns so it never wraps; '' if too little room or width unknown. */
export function fitGhost(text, room) {
  if (room < 4) return '';
  const g = graphemeWidths(text);
  if (!g) return '';
  const total = g.reduce((n, x) => n + x.w, 0);
  if (total <= room) return text;
  let used = 0;
  let out = '';
  for (const { segment, w } of g) {
    if (used + w > room - 1) break;
    used += w; out += segment;
  }
  return `${out}…`;
}

/**
 * Attach the ghost to a readline interface. TTY only: returns null otherwise.
 * `begin()` starts a request and returns its abort signal; `offer(text, signal)`
 * hands the answer back and is ignored if that request was cancelled.
 */
export function attachGhost(rl, input, output) {
  if (!input?.isTTY || !output?.isTTY) return null;
  let ac = null;          // the request in flight, if any
  let text = '';          // an accepted-able suggestion, shown or waiting for a prompt
  let shown = false;
  let open = false;       // a question is waiting for a line
  let fresh = false;      // ...and it guards something

  const erase = () => {
    if (!shown) return;
    shown = false;
    output.write(ERASE);
  };
  const draw = () => {
    if (shown || !ghostVisible({ text, line: rl.line, fresh, enabled: open })) return;
    const cols = output.columns || 80;
    const room = cols - (rl.getCursorPos?.().cols ?? 0) - 1;
    const part = fitGhost(text, room);
    if (!part) return;
    shown = true;
    output.write(`${SAVE}${DIM}${part}${RESET}${RESTORE}`);
  };
  const dismiss = () => {
    ac?.abort(); ac = null;
    erase();
    text = '';
  };

  // A resize makes readline repaint the line, which wipes the ghost.
  output.on('resize', dismiss);

  input.prependListener('keypress', (_s, key) => {
    if (!ac && !text) return;
    if (key?.name === 'tab' && !key.ctrl && !key.meta && !key.shift && shown && ghostVisible({ text, line: rl.line, fresh, enabled: open })) {
      const accepted = text;
      dismiss();
      rl.write(accepted);          // readline's own Tab then finds a non-slash line and does nothing
      return;
    }
    dismiss();
  });

  return {
    begin() { dismiss(); ac = new AbortController(); return ac.signal; },
    offer(raw, signal) {
      if (!signal || signal.aborted || fresh) return false;
      const clean = cleanSuggestion(raw);
      if (!clean) return false;
      text = clean;
      draw();
      return true;
    },
    /** A line is being asked for. `guarded` is the `fresh` flag: nothing is ever offered there. */
    questionOpened({ guarded = false } = {}) {
      fresh = guarded;
      if (guarded) { dismiss(); return; }
      open = true;
      draw();
    },
    questionClosed() { open = false; fresh = false; dismiss(); },
    dismiss,
    get text() { return text; },
    get shown() { return shown; },
  };
}
