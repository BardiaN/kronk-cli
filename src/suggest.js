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

/** Longest suggestion kept, in characters. */
export const MAX_CHARS = 160;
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
 * Empty when nothing usable is left. A reply that starts with `/` is dropped:
 * accepted and Entered it would run a command the user never typed.
 */
export function cleanSuggestion(raw, max = MAX_CHARS) {
  let s = String(raw ?? '').trim().split(/\r?\n/).find((l) => l.trim()) ?? '';
  s = cleanItemText(s).replace(/^(["'`“‘])(.*)(["'`”’])$/, '$2').trim();
  if (s.length > max) s = `${s.slice(0, max - 1).trimEnd()}…`;
  if (!s || s.startsWith('/')) return '';
  return s;
}

/** The conversation as it goes on the wire, plus the instruction as a final user message. */
export function suggestMessages(wire) {
  return [...wire, { role: 'user', content: INSTRUCTION }];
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
 * The tool definitions are the real request's, with `tool_choice: none`, so
 * the prompt prefix the server renders is the same one it already cached for
 * the turn; dropping them would change the system block and miss the cache.
 */
export async function requestSuggestion({
  wire, tools, model, signal, preserveThinking = false, timeoutMs = TIMEOUT_MS, stream = streamChat,
}) {
  const ac = new AbortController();
  const stop = () => ac.abort();
  if (signal?.aborted) return '';
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, timeoutMs);
  timer.unref?.();
  let text = '';
  try {
    for await (const ev of stream({
      model,
      messages: suggestMessages(wire),
      tools,
      toolChoice: 'none',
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

/** The text as drawn: cut to the room left on the line, so it never wraps. */
export function fitGhost(text, room) {
  if (room < 4) return '';
  return text.length <= room ? text : `${text.slice(0, room - 1)}…`;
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

  input.prependListener('keypress', (_s, key) => {
    if (!ac && !text) return;
    if (key?.name === 'tab' && !key.ctrl && !key.meta && shown && ghostVisible({ text, line: rl.line, fresh, enabled: open })) {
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
