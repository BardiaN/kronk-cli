import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { complete, commandNames, completerFor } from '../src/complete.js';
import { deferredPrompt } from '../src/prompt.js';

const sources = {
  models: () => ['qwen3-35b/AGENT', 'qwen3-35b', 'Llama-8B'],
  sessions: () => ['mf3k9a-1a2b3c', 'mf3k00-ffeedd'],
  presets: () => ({ review: 'x', 'release-notes': 'y' }),
};

test('a command prefix completes to every matching command', () => {
  const [hits, sub] = complete('/mo', sources);
  assert.deepEqual(hits, ['/model', '/models']);
  assert.equal(sub, '/mo');
});

test('a unique prefix gives one hit', () => {
  assert.deepEqual(complete('/res', sources)[0], ['/resume']);
  assert.deepEqual(complete('/thinki', sources)[0], ['/thinking']);
});

test('a bare slash lists everything, built-ins and presets', () => {
  const [hits] = complete('/', sources);
  assert.ok(hits.includes('/help') && hits.includes('/exit') && hits.includes('/review'));
  assert.equal(hits.length, commandNames(sources.presets()).length);
});

test('preset names complete as commands', () => {
  assert.deepEqual(complete('/re', sources)[0], ['/release-notes', '/resume', '/review']);
});

test('case does not matter, and the hit keeps its own case', () => {
  assert.deepEqual(complete('/MO', sources)[0], ['/model', '/models']);
  assert.deepEqual(complete('/model LLA', sources)[0], ['Llama-8B']);
});

test('/model completes served model ids, replacing only the argument', () => {
  const [hits, sub] = complete('/model q', sources);
  assert.deepEqual(hits, ['qwen3-35b/AGENT', 'qwen3-35b']);
  assert.equal(sub, 'q');
  assert.deepEqual(complete('/model ', sources), [sources.models(), '']);
});

test('/model matches any substring of an id, as /model itself does, prefix matches first', () => {
  const ids = { models: () => ['unsloth/Qwen3-35B/AGENT', 'unsloth/Llama', 'quick'] };
  assert.deepEqual(complete('/model q', ids), [['quick', 'unsloth/Qwen3-35B/AGENT'], 'q']);
  assert.deepEqual(complete('/model QWEN', ids)[0], ['unsloth/Qwen3-35B/AGENT']);
  assert.deepEqual(complete('/help mod', sources)[0], ['model', 'models'], 'other arguments stay prefix-only');
});

test('/model with no match offers nothing', () => {
  assert.deepEqual(complete('/model zzz', sources), [[], 'zzz']);
});

test('/resume completes saved session ids', () => {
  assert.deepEqual(complete('/resume mf3k0', sources), [['mf3k00-ffeedd'], 'mf3k0']);
  assert.equal(complete('/resume ', sources)[0].length, 2);
});

test('/theme and /steps complete their fixed arguments', () => {
  assert.deepEqual(complete('/theme d', sources), [['dark'], 'd']);
  assert.deepEqual(complete('/theme ', sources)[0], ['dark', 'light']);
  assert.deepEqual(complete('/steps o', sources), [['off'], 'o']);
});

test('/help completes command names, with or without the slash', () => {
  assert.deepEqual(complete('/help mod', sources), [['model', 'models'], 'mod']);
  assert.deepEqual(complete('/help /mod', sources), [['model', 'models'], 'mod']);
  assert.ok(complete('/help rev', sources)[0].includes('review'));
});

test('commands with no arguments offer nothing after the space', () => {
  assert.deepEqual(complete('/exit ', sources), [[], '']);
  assert.deepEqual(complete('/auto x', sources), [[], 'x']);
});

test('a second argument offers nothing', () => {
  assert.deepEqual(complete('/model qwen3-35b x', sources)[0], []);
});

test('an unknown command offers nothing', () => {
  assert.deepEqual(complete('/zzz', sources), [[], '/zzz']);
  assert.deepEqual(complete('/zzz a', sources)[0], []);
});

test('plain input is never completed', () => {
  assert.deepEqual(complete('', sources), [[], '']);
  assert.deepEqual(complete('hello /mo', sources), [[], 'hello /mo']);
  assert.deepEqual(complete(' /mo', sources), [[], ' /mo']);
});

test('missing or throwing sources are survivable', () => {
  assert.deepEqual(complete('/model q'), [[], 'q']);
  assert.deepEqual(complete('/model q', { models: () => { throw new Error('x'); } }), [[], 'q']);
  assert.deepEqual(complete('/model q', { models: () => null }), [[], 'q']);
});

test('sources are read at call time, so new entries show up', () => {
  const ids = ['a'];
  const live = { models: () => ids };
  assert.deepEqual(complete('/model ', live)[0], ['a']);
  ids.push('b');
  assert.deepEqual(complete('/model ', live)[0], ['a', 'b']);
});

test('the completer is only wired for a terminal', () => {
  assert.equal(completerFor({ isTTY: false }, sources), undefined);
  assert.equal(completerFor(undefined, sources), undefined);
  assert.equal(typeof completerFor({ isTTY: true }, sources), 'function');
});

test('the prompt hands the completer to readline', async () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new PassThrough();
  output.isTTY = true;
  output.resume();
  const rl = deferredPrompt({ input, output, completer: completerFor(input, sources) });
  const answer = rl.question('› ');
  input.write('/resu\t');
  await new Promise((r) => setTimeout(r, 50));
  input.write('\n');
  assert.equal(await answer, '/resume');
  rl.close();
});
