import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyLines } from '../src/distill.js';

const noisy = [
  ...Array.from({ length: 400 }, (_, i) => `[${i + 1}/400] Building @acme/module-${i} ... transpiling`),
  "ERROR: src/api/handlers.ts:142:11 - TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
  'ERROR: src/api/handlers.ts:207:3 - TS2554: Expected 2 arguments, but got 1.',
  'Tests: 14 failed, 203 passed, 217 total',
].join('\n');

test('finds the needles in 400 lines of build chatter', () => {
  const hits = keyLines(noisy);
  assert.equal(hits.length, 3, `expected 3 signal lines, got ${hits.length}`);
  assert.ok(hits.some((l) => l.includes('TS2345')));
  assert.ok(hits.some((l) => l.includes('TS2554')));
  assert.ok(hits.some((l) => l.includes('14 failed')));
});

test('keeps error text byte-for-byte', () => {
  const [first] = keyLines(noisy);
  assert.ok(first.includes("Argument of type 'string' is not assignable to parameter of type 'number'."));
});

test('reports nothing for clean output', () => {
  assert.deepEqual(keyLines('built 3 packages\nall good\ndone in 4s'), []);
});

test('de-duplicates identical repeated errors', () => {
  const repeated = Array.from({ length: 50 }, () => 'ERROR: connection refused').join('\n');
  assert.equal(keyLines(repeated).length, 1);
});

test('caps runaway matches and says so', () => {
  const many = Array.from({ length: 500 }, (_, i) => `ERROR: failure number ${i}`).join('\n');
  const hits = keyLines(many, 10);
  assert.equal(hits.length, 11);
  assert.match(hits.at(-1), /more matches suppressed/);
});

test('truncates a single enormous line', () => {
  const hits = keyLines(`ERROR: ${'y'.repeat(2000)}`);
  assert.ok(hits[0].length <= 510);
  assert.ok(hits[0].endsWith('…'));
});

test('skips progress-bar noise that happens to contain a keyword', () => {
  assert.deepEqual(keyLines('[12/40] \n  50%\n⠹ working'), []);
});

test('recognises varied failure vocabularies', () => {
  for (const line of [
    'Traceback (most recent call last):',
    'panic: runtime error: index out of range',
    'FATAL: could not connect',
    'Error: ENOENT: no such file or directory',
    'AssertionError: expected 1 to equal 2',
    'npm ERR! code ECONNREFUSED',
    'exit code 1',
  ]) {
    assert.equal(keyLines(line).length, 1, `missed: ${line}`);
  }
});

import { shouldDistill, isInstructionFile } from '../src/distill.js';
import { sliceLines } from '../src/tools.js';
import { config } from '../src/config.js';

const big = (n) => 'x'.repeat(n);

test('a large SKILL.md or context-file read passes through untouched', () => {
  const n = config.distillReadAt + 1000;
  for (const path of ['.claude/skills/gabb-env/SKILL.md', 'AGENTS.md', 'sub/CLAUDE.md', 'KRONK.md']) {
    assert.equal(isInstructionFile(path), true, path);
    assert.equal(shouldDistill(big(n), { tool: 'read_file', args: { path } }), false, path);
  }
  assert.equal(isInstructionFile('src/app.js'), false);
  assert.equal(isInstructionFile('docs/agents.md'), true);
  assert.equal(isInstructionFile('x/skill.md'), true);
});

test('a large plain file below the read_file threshold is not distilled; a bash log of that size is', () => {
  const n = config.distillAt + 5000;
  assert.ok(n < config.distillReadAt);
  assert.equal(shouldDistill(big(n), { tool: 'read_file', args: { path: 'src/app.js' } }), false);
  assert.equal(shouldDistill(big(n), { tool: 'bash', args: { cmd: 'npm test' } }), true);
  assert.equal(shouldDistill(big(config.distillReadAt), { tool: 'read_file', args: { path: 'src/app.js' } }), true);
});

test('read_file offset and limit return the exact lines', () => {
  const text = ['a', 'b', 'c', 'd', 'e'].join('\n');
  assert.equal(sliceLines(text, {}), text);
  assert.equal(sliceLines(text, { offset: 2, limit: 2 }), 'b\nc');
  assert.equal(sliceLines(text, { offset: 4 }), 'd\ne');
  assert.equal(sliceLines(text, { limit: 1 }), 'a');
});

test('a read_file with offset or limit is never distilled', () => {
  const n = config.distillReadAt + 1000;
  assert.equal(shouldDistill(big(n), { tool: 'read_file', args: { path: 'min.js', offset: 1 } }), false);
  assert.equal(shouldDistill(big(n), { tool: 'read_file', args: { path: 'min.js', limit: 50 } }), false);
  assert.equal(shouldDistill(big(n), { tool: 'read_file', args: { path: 'min.js' } }), true);
});
