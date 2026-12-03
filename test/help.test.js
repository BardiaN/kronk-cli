import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMMAND_HELP, COMMAND_NAMES, helpFor, normalizeCommand } from '../src/help.js';
import { BUILTINS } from '../src/presets.js';
import { commandNames } from '../src/complete.js';

function readmeCommands() {
  const md = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const section = md.split('## REPL commands')[1].split('\n## ')[0].split('\n### ')[0];
  const names = [];
  for (const row of section.split('\n').filter((l) => /^\|\s*`\//.test(l))) {
    const first = row.split('|')[1];
    for (const m of first.matchAll(/`\/([a-z]+)/g)) names.push(m[1]);
  }
  return names;
}

test('every command in the README table has help', () => {
  const names = readmeCommands();
  assert.ok(names.length >= 18, `parsed ${names.length} commands`);
  for (const n of names) {
    if (n === 'quit') { assert.equal(helpFor('quit').found, true); continue; }
    assert.ok(COMMAND_HELP[n], `no help for /${n}`);
  }
});

test('every entry has usage, summary and detail, and is exported by name', () => {
  for (const [n, e] of Object.entries(COMMAND_HELP)) {
    assert.ok(e.usage.startsWith(`/${n}`), n);
    assert.ok(e.summary && e.detail.length, n);
  }
  assert.deepEqual(COMMAND_NAMES, Object.keys(COMMAND_HELP).sort());
});

test('BUILTINS and COMMAND_HELP name the same commands', () => {
  const documented = new Set([...Object.keys(COMMAND_HELP), 'quit']);
  for (const n of BUILTINS) assert.ok(documented.has(n), `/${n} is a built-in with no COMMAND_HELP entry`);
  for (const n of Object.keys(COMMAND_HELP)) assert.ok(BUILTINS.has(n), `COMMAND_HELP has /${n}, which is not in BUILTINS`);
  for (const n of ['plan', 'status']) assert.equal(helpFor(n).found, true, n);
});

test('tab completion of /help offers every built-in command', () => {
  assert.deepEqual(commandNames([]), [...BUILTINS].sort());
  for (const n of COMMAND_NAMES) assert.ok(commandNames([]).includes(n), n);
});

test('slash, case and the /quit alias are accepted', () => {
  const a = helpFor('model');
  assert.equal(a.found, true);
  assert.deepEqual(helpFor('/model'), a);
  assert.deepEqual(helpFor(' /MoDeL '), a);
  assert.equal(normalizeCommand('/QUIT'), 'exit');
  assert.deepEqual(helpFor('quit'), helpFor('exit'));
});

test('unknown commands say so and suggest close matches', () => {
  const r = helpFor('modle');
  assert.equal(r.found, false);
  assert.match(r.lines[0], /unknown command "modle"/);
  assert.match(r.lines[0], /\/model/);
  assert.match(helpFor('zzzzzz').lines[0], /\/help lists/);
  assert.equal(helpFor('constructor').found, false);
  assert.equal(helpFor('').found, false);
});
