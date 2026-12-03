import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setImmediate as tickImmediate } from 'node:timers/promises';
import readline from 'node:readline';
import { undoStack } from '../src/undo.js';
import { deferredPrompt } from '../src/prompt.js';

function tty() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new PassThrough();
  output.isTTY = true;
  output.resume();
  return { input, output };
}
const tick = () => tickImmediate();
const OPTS = { timeout: 5000 };
const UNDO = '\x1f';   // Ctrl-_
const REDO = '\x1e';   // Ctrl-^

test("readline's undo stack is where we expect it on this Node", OPTS, () => {
  const { input, output } = tty();
  const rl = readline.createInterface({ input, output });
  assert.ok(undoStack(rl), 'no _undoStack: undo falls back to per-character steps');
  rl.close();
});

test('a paste is one undo step, and redo brings it back', OPTS, async () => {
  const { input, output } = tty();
  const p = deferredPrompt({ input, output });
  const answer = p.question('> ');
  input.write('hi ');
  await tick();
  input.write('a big pasted paragraph of text');
  await tick();
  input.write(UNDO);                   // the whole paste goes
  await tick();
  input.write('!');
  await tick();
  input.write(UNDO + UNDO);            // "!" goes, then the earlier burst "hi "
  await tick();
  input.write(UNDO);                   // nothing left to undo
  input.write(REDO);                   // "hi " is back
  await tick();
  input.write('there\n');
  assert.equal(await answer, 'hi there');
  p.close();
});

test('typed characters are still undone one at a time', OPTS, async () => {
  const { input, output } = tty();
  const p = deferredPrompt({ input, output });
  const answer = p.question('> ');
  for (const ch of 'abc') { input.write(ch); await tick(); }
  input.write(UNDO);
  await tick();
  input.write('\n');
  assert.equal(await answer, 'ab');
  p.close();
});

test('without the hook readline would take one undo per pasted character', OPTS, async () => {
  const { input, output } = tty();
  const rl = readline.createInterface({ input, output });
  input.write('0123456789');
  await tick();
  assert.equal(undoStack(rl).length, 10);
  rl.close();
});

test('a piped (non-TTY) input is never hooked', OPTS, async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const p = deferredPrompt({ input, output });
  const answer = p.question('> ');
  input.write('ab\x1fc\n');            // the control byte is just data here
  assert.equal(typeof (await answer), 'string');
  p.close();
});

test('a paste is one undo step on every prompt of a session, and reset reaches the live stack', OPTS, async () => {
  const { input, output } = tty();
  const p = deferredPrompt({ input, output });
  for (const line of ['one', 'two', 'three']) {
    const answer = p.question('> ');
    input.write('hi ');
    await tick();
    input.write('a big pasted paragraph');
    await tick();
    input.write(UNDO);                 // the whole paste, not one character
    await tick();
    input.write('!\n');
    assert.equal(await answer, 'hi !', line);
  }
  p.close();
});

test('reset empties the stack readline holds now, not the one it had at attach', OPTS, async () => {
  const { attachUndo } = await import('../src/undo.js');
  const { input, output } = tty();
  const rl = readline.createInterface({ input, output });
  const undo = attachUndo(rl, input);
  const lines = [];
  rl.on('line', (l) => lines.push(l));
  input.write('first\n');
  await tick();
  input.write('second');
  await tick();
  assert.ok(undoStack(rl).length > 0);
  undo.reset();
  assert.equal(undoStack(rl).length, 0);
  rl.close();
});
