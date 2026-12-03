/**
 * Tab completion for the REPL's slash commands and their arguments.
 *
 * Pure: `complete(line, sources)` is readline's completer shape, `[hits,
 * substring]`, where `substring` is the tail of `line` the hits replace. It
 * does no I/O. Everything that changes during a session — the models Kronk
 * serves, the saved sessions, the presets — arrives as a function in
 * `sources`, called when Tab is pressed, so a model pulled or a session saved
 * after startup is offered without a restart and without a request per
 * keystroke.
 *
 * Only a line that starts with `/` completes. Anything else is a prompt for
 * the model, and Tab there offers nothing and changes nothing.
 */
import { BUILTINS } from './presets.js';

/** Arguments a command takes from a fixed set. */
const FIXED = {
  theme: ['dark', 'light'],
  steps: ['off'],
};

const lower = (s) => s.toLowerCase();
const startsWith = (word, part) => lower(word).startsWith(lower(part));
const call = (fn) => { try { return fn?.() ?? []; } catch { return []; } };
const asList = (v) => (Array.isArray(v) ? v : Object.keys(v ?? {}));

/** Every command word, built-ins and presets, without the slash. */
export function commandNames(presets) {
  return [...new Set([...BUILTINS, ...asList(presets)])].sort();
}

/**
 * @param {string} line  the text before the cursor
 * @param {{ models?: () => string[], sessions?: () => string[],
 *           presets?: () => string[] | Record<string, string> }} [sources]
 * @returns {[string[], string]}
 */
export function complete(line, sources = {}) {
  if (typeof line !== 'string' || !line.startsWith('/')) return [[], line ?? ''];

  const space = line.search(/\s/);
  // Still typing the command word: `/mo` -> /model, /models.
  if (space === -1) {
    const names = commandNames(call(sources.presets));
    return [names.filter((n) => startsWith(n, line.slice(1))).map((n) => `/${n}`), line];
  }

  const command = lower(line.slice(1, space));
  const rest = line.slice(space).replace(/^\s+/, '');
  // One argument only: a second word has nothing to offer.
  if (/\s/.test(rest)) return [[], rest];

  let options;
  if (command === 'model') options = call(sources.models);
  else if (command === 'resume') options = call(sources.sessions);
  else if (command === 'help') options = commandNames(call(sources.presets));
  else options = FIXED[command] ?? [];

  // A bare `/help /mo` is as good as `/help mo`.
  const part = command === 'help' ? rest.replace(/^\//, '') : rest;
  // `/model` takes any substring of an id (src/resolve.js), so its Tab does
  // too, prefix matches first. Readline only inserts text when every hit
  // extends what was typed, so a substring hit is listed, not spliced in.
  const hits = command === 'model'
    ? [...options.filter((o) => startsWith(o, part)),
       ...options.filter((o) => !startsWith(o, part) && lower(o).includes(lower(part)))]
    : options.filter((o) => startsWith(o, part));
  return [hits, part];
}

/**
 * The `completer` for readline, or undefined when stdin is not a terminal:
 * piped input must reach the line reader byte for byte.
 */
export function completerFor(input, sources) {
  return input?.isTTY ? (line) => complete(line, sources) : undefined;
}
