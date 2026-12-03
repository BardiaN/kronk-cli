/**
 * Undo and redo while typing at the prompt, and what makes a paste one step.
 *
 * Node's readline already has both, on every version this package supports
 * (Node 20, 22 and 24): Ctrl+_ undoes and Ctrl+^ redoes. Most terminals send
 * the Ctrl+_ byte for Ctrl+/ and Ctrl+- too. Ctrl+Z is not involved and still
 * suspends. What readline does not do is group anything: every typed character
 * is its own undo step, and readline replays a paste as one keypress per
 * character, so undoing a large paste took one keystroke per character.
 *
 * Readline's undo stack is a private, symbol-keyed array of `{ text, cursor }`
 * snapshots, each the state *before* a change. This module collapses the
 * snapshots a burst of keypresses pushed within one event-loop turn into the
 * one taken before the burst, so a paste is a single step. It only ever
 * shortens that array, and does nothing if the array is not there, in which
 * case undo falls back to readline's own per-character behaviour.
 *
 * Nothing here touches raw mode: it listens for `keypress`, which readline has
 * already made stdin emit. Piped (non-TTY) input is never hooked.
 */
import { setImmediate } from 'node:timers';

/** The undo stack of an interface, or null if this Node keeps it elsewhere. */
export function undoStack(rl) {
  const sym = Object.getOwnPropertySymbols(rl).find((s) => s.description === '_undoStack');
  const stack = sym && rl[sym];
  return Array.isArray(stack) ? stack : null;
}

export function attachUndo(rl, input) {
  if (!input?.isTTY) return null;
  if (!undoStack(rl)) return null;

  // Readline swaps in a fresh array after every submitted line, so the stack
  // is looked up on each use; holding the first one works for one prompt only.
  let tick = 0;
  let scheduled = false;
  let burstTick = -1;
  let burstBase = 0;                 // stack length before the burst's first keypress
  let seen = 0;                      // stack length after the previous keypress
  let last = undoStack(rl);          // the array `seen` describes

  input.on('keypress', (_s, key) => {
    const stack = undoStack(rl);
    if (!stack) return;
    if (stack !== last) { last = stack; seen = 0; burstTick = -1; }   // a new array starts empty
    if (!scheduled) { scheduled = true; setImmediate(() => { tick++; scheduled = false; }); }
    if (key?.sequence === '\x1f' || key?.sequence === '\x1e') { seen = stack.length; return; }   // undo, redo
    if (burstTick !== tick) { burstTick = tick; burstBase = seen; }
    // One step per burst: keep the snapshot from before it began, drop the rest.
    if (stack.length > burstBase + 1) stack.length = burstBase + 1;
    seen = stack.length;
  });
  return { reset: () => { const stack = undoStack(rl); if (stack) stack.length = 0; seen = 0; } };
}
