import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import {
  displayWidth, cleanSuggestion, suggestMessages, worthAsking, requestSuggestion, ghostVisible, fitGhost,
  INSTRUCTION, MAX_CHARS, MAX_TOKENS, MAX_CONTEXT_CHARS, MAX_CONTEXT_MESSAGES,
} from '../src/suggest.js';
import { deferredPrompt } from '../src/prompt.js';
import { completerFor } from '../src/complete.js';
import { KNOWN_KEYS } from '../src/status.js';

const OPTS = { timeout: 5000 };

// ---- pure pieces -----------------------------------------------------------

test('a suggestion is one clean line: ANSI, control characters, newlines and quotes are gone', () => {
  assert.equal(cleanSuggestion('"run the tests"'), 'run the tests');
  assert.equal(cleanSuggestion('\x1b[31mrun\x1b[0m the\ttests\nand then stop'), 'run the tests');
  assert.equal(cleanSuggestion('\n\n  commit it  \n'), 'commit it');
  assert.equal(cleanSuggestion('\x1b]0;evil\x07ok'), 'ok');
  assert.equal(cleanSuggestion('a\x00b\x7fc'), 'a b c');
});

test('a suggestion that could become a command is dropped', () => {
  assert.equal(cleanSuggestion('/auto'), '');
  assert.equal(cleanSuggestion('"/exit"'), '');
  assert.equal(cleanSuggestion('   '), '');
  assert.equal(cleanSuggestion(null), '');
});

test('a suggestion is capped', () => {
  const s = cleanSuggestion('word '.repeat(200));
  assert.ok(s.length <= MAX_CHARS, String(s.length));
  assert.ok(s.endsWith('…'));
});

test('the request is a bounded plain-text window of recent turns plus the instruction', () => {
  const wire = [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'u' },
    { role: 'assistant', content: '', tool_calls: [{ id: '1' }] }, { role: 'tool', content: 'TOOLOUT' },
    { role: 'assistant', content: 'a' }];
  const out = suggestMessages(wire);
  assert.equal(out.length, 1);
  assert.equal(out[0].role, 'user');
  assert.match(out[0].content, /User: u\n\nAssistant: a\n\n/);
  assert.ok(out[0].content.endsWith(INSTRUCTION));
  assert.doesNotMatch(out[0].content, /SYS|TOOLOUT/);
  assert.equal(wire.length, 5, 'the caller\'s array is not modified');
});

test('a long conversation is cut to the last messages and a character budget', () => {
  const wire = Array.from({ length: 50 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i} ${'x'.repeat(3000)}` }));
  const body = suggestMessages(wire)[0].content;
  assert.ok(body.length <= MAX_CONTEXT_CHARS + 1000, `${body.length}`);
  assert.match(body, /m49 /);
  assert.doesNotMatch(body, /m10 /);
  assert.ok((body.match(/^(User|Assistant): /gm) ?? []).length <= MAX_CONTEXT_MESSAGES);
});

test('a suggestion that mentions /file or a command anywhere is dropped', () => {
  for (const bad of ['compare it with /file /etc/hosts', 'compare it with /file "/etc/passwd"', 'read this /file',
    'READ /FILE /etc/hosts', 'then run /exit', 'try \\/file x']) {
    assert.equal(cleanSuggestion(bad), '', bad);
  }
  assert.equal(cleanSuggestion('ok\n/auto'), 'ok');
  assert.equal(cleanSuggestion('/FILE x'), '');
  assert.equal(cleanSuggestion('look in src/file handling'), 'look in src/file handling');
});

test('bidi and zero-width characters are stripped', () => {
  assert.equal(cleanSuggestion('run\u202etxt.exe\u202c the\u200b tests\u2066\u2069\ufeff'), 'runtxt.exe the tests');
});

test('only a finished answer is worth a suggestion', () => {
  const sys = { role: 'system', content: 's' };
  const u = { role: 'user', content: 'u' };
  assert.equal(worthAsking([sys, u, { role: 'assistant', content: 'done' }]), true);
  assert.equal(worthAsking([sys, u]), false);
  assert.equal(worthAsking([sys, u, { role: 'assistant', content: '(interrupted)' }]), false);
  assert.equal(worthAsking([sys, u, { role: 'assistant', content: '', tool_calls: [{}] }]), false);
  assert.equal(worthAsking([sys]), false);
});

test('visibility: never at a guarded question, never over typed text', () => {
  assert.equal(ghostVisible({ text: 'x', line: '', fresh: false }), true);
  assert.equal(ghostVisible({ text: 'x', line: '', fresh: true }), false);
  assert.equal(ghostVisible({ text: 'x', line: 'a', fresh: false }), false);
  assert.equal(ghostVisible({ text: '', line: '', fresh: false }), false);
  assert.equal(ghostVisible({ text: 'x', line: '', fresh: false, enabled: false }), false);
});

test('the ghost is cut to the room on the line', () => {
  assert.equal(fitGhost('hello world', 40), 'hello world');
  assert.equal(fitGhost('hello world', 6), 'hello…');
  assert.equal(fitGhost('hello', 2), '');
});

test('requestSuggestion sends the small, tool-less, no-reasoning request and cleans the reply', OPTS, async () => {
  let seen;
  const stream = async function* (a) {
    seen = a;
    yield { type: 'reasoning', value: 'hmm' };
    yield { type: 'text', value: '"run the ' };
    yield { type: 'text', value: 'tests"\nignored' };
    yield { type: 'done', calls: [], finish: 'stop' };
  };
  const text = await requestSuggestion({
    wire: [{ role: 'system', content: 's' }, { role: 'assistant', content: 'a' }], model: 'm', stream,
  });
  assert.equal(text, 'run the tests');
  assert.equal(seen.maxTokens, MAX_TOKENS);
  assert.equal(seen.noThink, true);
  assert.equal(seen.tools, undefined, 'no tool definitions: they would not reuse the cache anyway');
  assert.equal(seen.toolChoice, undefined);
  assert.equal(seen.messages.length, 1);
  assert.equal(seen.model, 'm');
});

test('a failing or cancelled request is silent', OPTS, async () => {
  const boom = async function* () { yield { type: 'usage', value: {} }; throw new Error('500'); };
  assert.equal(await requestSuggestion({ wire: [], model: 'm', stream: boom }), '');
  const ac = new AbortController();
  const slow = async function* ({ signal }) {
    await new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))));
    yield { type: 'text', value: 'never' };
  };
  const p = requestSuggestion({ wire: [], model: 'm', stream: slow, signal: ac.signal });
  ac.abort();
  assert.equal(await p, '');
  assert.equal(await requestSuggestion({ wire: [], model: 'm', stream: slow, timeoutMs: 10 }), '');
});

test('the config key is one /status knows', () => {
  assert.ok(KNOWN_KEYS.includes('suggest'));
});

// ---- the ghost on a fake terminal -----------------------------------------

function term() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new PassThrough();
  output.isTTY = true;
  output.columns = 80;
  let out = '';
  output.on('data', (d) => { out += d; });
  const rl = deferredPrompt({
    input, output, suggestions: true,
    completer: completerFor(input, { models: () => ['model-a'], presets: () => [] }),
  });
  return { input, output, rl, out: () => out, reset: () => { out = ''; } };
}
const GHOST = '\x1b7\x1b[2m';

test('Tab on the empty line accepts the suggestion into the line; Enter then sends it', OPTS, async () => {
  const t = term();
  const q = t.rl.question('> ');
  const sig = t.rl.suggestBegin();
  assert.ok(sig);
  t.rl.suggestOffer('run the tests', sig);
  assert.ok(t.out().includes(`${GHOST}run the tests`), 'drawn dim after the cursor');
  t.reset();
  t.input.write('\t');
  await tick();
  assert.ok(t.out().includes('\x1b[K'), 'ghost erased');
  assert.ok(t.out().includes('run the tests'), 'typed into the line');
  t.input.write('\n');
  assert.equal(await q, 'run the tests');
  t.rl.close();
});

test('Enter on an empty line does not send the suggestion', OPTS, async () => {
  const t = term();
  const q = t.rl.question('> ');
  t.rl.suggestOffer('run the tests', t.rl.suggestBegin());
  t.input.write('\n');
  assert.equal(await q, '');
  t.rl.close();
});

test('any other key clears the ghost and cancels the request', OPTS, async () => {
  const t = term();
  const q = t.rl.question('> ');
  const sig = t.rl.suggestBegin();
  t.input.write('a');
  await tick();
  assert.equal(sig.aborted, true);
  assert.equal(t.rl.suggestOffer('late answer', sig), false, 'a cancelled request is never shown');
  assert.ok(!t.out().includes(GHOST));
  t.input.write('\n');
  assert.equal(await q, 'a');
  t.rl.close();
});

test('the first keystroke erases a drawn ghost before the character is echoed', OPTS, async () => {
  const t = term();
  const q = t.rl.question('> ');
  t.rl.suggestOffer('run the tests', t.rl.suggestBegin());
  t.reset();
  t.input.write('x');
  await tick();
  const o = t.out();
  assert.ok(o.indexOf('\x1b[K') !== -1 && o.indexOf('\x1b[K') < o.indexOf('x'));
  t.input.write('\n');
  assert.equal(await q, 'x');
  t.rl.close();
});

test('Tab on a slash line still completes the command, with a ghost pending', OPTS, async () => {
  const t = term();
  const q = t.rl.question('> ');
  t.rl.suggestOffer('run the tests', t.rl.suggestBegin());
  t.input.write('/mod');
  await tick();
  t.input.write('\t');
  await tick();
  t.input.write('\n');
  const line = await q;
  assert.ok(line.startsWith('/model'), line);
  assert.ok(!line.includes('run the tests'));
  t.rl.close();
});

test('a suggestion that arrives before the next prompt is shown when it opens', OPTS, async () => {
  const t = term();
  const first = t.rl.question('> ');
  t.input.write('hi\n');
  await first;
  const sig = t.rl.suggestBegin();
  assert.equal(t.rl.suggestOffer('commit it', sig), true);   // between questions
  t.reset();
  const q = t.rl.question('> ');
  assert.ok(t.out().includes(`${GHOST}commit it`));
  t.input.write('\n');
  await q;
  t.rl.close();
});

test('never shown or accepted at a fresh question, and a pending one is dropped', OPTS, async () => {
  const t = term();
  const first = t.rl.question('> ');
  t.input.write('hi\n');
  await first;
  const sig = t.rl.suggestBegin();
  t.rl.suggestOffer('yes, do it', sig);                       // pending, not yet shown
  t.reset();
  const q = t.rl.question('approve? [y/N] ', { fresh: true });
  assert.equal(sig.aborted, true, 'the request is cancelled');
  assert.equal(t.rl.suggestOffer('y', sig), false);
  const sig2 = t.rl.suggestBegin();
  assert.equal(t.rl.suggestOffer('y', sig2), false, 'refused while the guarded question is open');
  assert.ok(!t.out().includes(GHOST), 'nothing drawn');
  t.input.write('\t');
  await tick();
  t.input.write('\n');
  assert.equal(await q, '', 'Tab accepted nothing');
  t.rl.close();
});

test('with suggestions off nothing is drawn and no request is started', OPTS, async () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new PassThrough();
  output.isTTY = true;
  output.resume();
  const rl = deferredPrompt({ input, output });
  const q = rl.question('> ');
  assert.equal(rl.suggestBegin(), null);
  assert.equal(rl.suggestOffer('x', null), false);
  input.write('\n');
  await q;
  rl.close();
});

test('piped input: no ghost, no escapes', OPTS, async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (d) => { out += d; });
  const rl = deferredPrompt({ input, output, suggestions: true });
  const q = rl.question('> ');
  assert.equal(rl.suggestBegin(), null);
  input.write('hello\n');
  assert.equal(await q, 'hello');
  assert.ok(!out.includes('\x1b'));
  rl.close();
});

test('undo still works after accepting a suggestion', OPTS, async () => {
  const t = term();
  const q = t.rl.question('> ');
  t.rl.suggestOffer('run the tests', t.rl.suggestBegin());
  t.input.write('\t');
  await tick();
  t.input.write('\x1f');          // Ctrl-_ undo
  await tick();
  t.input.write('\n');
  assert.equal(await q, '');
  t.rl.close();
});

test('the ghost is cut by terminal columns, not code units', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('日本語'), 6);
  assert.equal(displayWidth('a😀b'), 4);
  assert.equal(displayWidth('e\u0301'), 1);
  assert.equal(displayWidth('a\x00'), null);
  for (const text of ['日本語のテストです', '😀😀😀😀😀😀', 'e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301', '👨\u200d👩\u200d👧 family ok']) {
    for (const room of [4, 5, 6, 7, 9]) {
      const out = fitGhost(text, room);
      assert.ok(out === '' || displayWidth(out) <= room, `${text} @${room} -> ${out} (${displayWidth(out)})`);
    }
  }
  assert.equal(fitGhost('日本語のテスト', 6), '日本…');
  assert.equal(fitGhost('e\u0301e\u0301e\u0301', 3), '');
});

test('shift+Tab does not accept, and a resize drops the ghost so Tab accepts nothing', OPTS, async () => {
  const t = term();
  const q = t.rl.question('> ');
  t.rl.suggestOffer('run the tests', t.rl.suggestBegin());
  t.input.write('\x1b[Z');                         // shift+Tab
  await tick();
  assert.ok(!t.out().includes('run the tests\x1b[0m\x1b8run'), 'not accepted');
  t.input.write('\n');
  assert.equal(await q, '');

  const q2 = t.rl.question('> ');
  const sig = t.rl.suggestBegin();
  t.rl.suggestOffer('run the tests', sig);
  t.output.emit('resize');
  assert.equal(sig.aborted, true);
  t.input.write('\t');
  await tick();
  t.input.write('\n');
  assert.equal(await q2, '', 'an invisible suggestion is not accepted');
  t.rl.close();
});
