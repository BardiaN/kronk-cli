import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmtContext, fmtUsage, statusLine, toolResultLines, contextLines } from '../src/ui.js';
import { PALETTES, useTheme } from '../src/theme.js';

// eslint-disable-next-line no-control-regex -- stripping ANSI is the point
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

test('context meter shows fraction, percent and a ten-cell bar', () => {
  const out = strip(fmtContext(13107, 131072));
  assert.match(out, /13k\/131k 10%/);
  assert.equal((out.match(/[▓░]/g) ?? []).length, 10);
});

test('an empty or unknown window renders nothing', () => {
  assert.equal(fmtContext(0, 131072), '');
  assert.equal(fmtContext(100, null), '');
});

test('a full window fills the bar', () => {
  assert.match(strip(fmtContext(131072, 131072)), /100% ▓{10}/);
});

test('usage line carries throughput and cache hits', () => {
  const out = strip(fmtUsage({
    prompt_tokens: 100, completion_tokens: 20, tokens_per_second: 78.4,
    time_to_first_token_ms: 233, prompt_tokens_details: { cached_tokens: 90 },
    completion_tokens_details: { reasoning_tokens: 5 },
  }, 131072));
  assert.match(out, /100→20 tok/);
  assert.match(out, /78\.4 tok\/s/);
  assert.match(out, /ttft 233ms/);
  assert.match(out, /90 cached/);
  assert.match(out, /5 thinking/);
});

test('usage line is empty without usage', () => {
  assert.equal(fmtUsage(null, 131072), '');
});

test('status line shows only what is active', () => {
  const quiet = strip(statusLine({
    model: 'unsloth/Model-Q4/AGENT', auto: false, yes: false, noThink: false,
    mcp: null, steps: Infinity, used: 0, window: 131072,
  }));
  assert.equal(quiet, '⏵ AGENT');

  const loud = strip(statusLine({
    model: 'unsloth/Model-Q4/AGENT', auto: true, yes: true, noThink: true,
    noPreserve: true, mcp: 'nx,kronk', steps: 50, used: 22000, window: 131072,
  }));
  assert.match(loud, /auto/);
  assert.match(loud, /no-think/);
  assert.match(loud, /no-preserve/);
  assert.match(loud, /mcp nx,kronk/);
  assert.match(loud, /steps 50/);
  assert.match(loud, /22k\/131k 17%/);
});

test('an unlimited step budget is not advertised', () => {
  const out = strip(statusLine({
    model: 'm', auto: false, yes: false, noThink: false,
    mcp: null, steps: Infinity, used: 0, window: 0,
  }));
  assert.ok(!out.includes('steps'));
});

test('a single-line error result is exactly one entry', () => {
  const lines = toolResultLines('error: exit code 128 after 0.0s').map(strip);
  assert.deepEqual(lines, ['  ✗ error: exit code 128 after 0.0s']);
});

test('a four-line error keeps every line, the rest indented four spaces', () => {
  const result = ['error: boom', 'cwd: /x', 'stderr:', 'fatal: not a git repository'].join('\n');
  const lines = toolResultLines(result).map(strip);
  assert.equal(lines.length, 4);
  assert.equal(lines[0], '  ✗ error: boom');
  assert.equal(lines[1], '    cwd: /x');
  assert.equal(lines[2], '    stderr:');
  assert.equal(lines[3], '    fatal: not a git repository');
});

test('a thirty-line error caps at 22 entries with the model-received note', () => {
  const result = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
  const lines = toolResultLines(result).map(strip);
  assert.equal(lines.length, 22);
  assert.equal(lines[0], '  ✗ line 0');
  assert.equal(lines[21], '    …9 more lines (the model received all of it)');
});

test('exactly 21 lines shows all 21 and no summary', () => {
  const result = Array.from({ length: 21 }, (_, i) => `line ${i}`).join('\n');
  const lines = toolResultLines(result).map(strip);
  assert.equal(lines.length, 21);
  assert.ok(!lines.some((l) => l.includes('more line')));
});

test('22 lines suppresses exactly one, singular', () => {
  const result = Array.from({ length: 22 }, (_, i) => `line ${i}`).join('\n');
  const lines = toolResultLines(result).map(strip);
  assert.equal(lines.length, 22);
  assert.equal(lines[21], '    …1 more line (the model received all of it)');
});

test('a 500-char line at position 2 is cut to 201 chars after the indent', () => {
  const long = 'x'.repeat(500);
  const result = `error: boom\n${long}`;
  const lines = toolResultLines(result).map(strip);
  const body = lines[1].slice(4); // drop the four-space indent
  assert.equal(body.length, 201);
  assert.equal(body, `${'x'.repeat(200)}…`);
});

test('a 500-char first line is never truncated', () => {
  const long = `error: ${'x'.repeat(500)}`;
  const lines = toolResultLines(long).map(strip);
  assert.equal(lines.length, 1);
  assert.equal(lines[0], `  ✗ ${long}`);
});

test('maxLines and maxWidth are honoured when passed explicitly', () => {
  const result = Array.from({ length: 5 }, (_, i) => `line ${i}`).join('\n');
  const lines = toolResultLines(result, { maxLines: 2, maxWidth: 3 }).map(strip);
  // first + 2 shown + summary
  assert.equal(lines.length, 4);
  assert.equal(lines[1], '    lin…');
  assert.equal(lines[3], '    …2 more lines (the model received all of it)');
});

// ---- the palette the line is actually painted in ------------------------

const STATUS = {
  model: 'unsloth/Model-Q4/AGENT', auto: false, yes: false, noThink: false,
  mcp: null, steps: Infinity, used: 22000, window: 131072,
};

test('the status line is painted in the palette for the background', () => {
  useTheme({ name: 'dark', colors: 256 });
  const dark = statusLine(STATUS);
  useTheme({ name: 'light' });
  const light = statusLine(STATUS);
  useTheme({ colors: 0 });

  assert.ok(dark.includes(`\x1b[${PALETTES[256].dark.grey}m`));
  assert.ok(light.includes(`\x1b[${PALETTES[256].light.grey}m`));
  assert.notEqual(dark, light);
  // Same line either way — only the escapes moved.
  assert.equal(strip(dark), strip(light));
});

test('the dark palette does not print the bright black that started this', () => {
  useTheme({ name: 'dark', colors: 256 });
  const line = statusLine(STATUS);
  useTheme({ colors: 0 });
  assert.ok(!line.includes('\x1b[90m'), 'SGR 90 is unreadable on a dark background');
});

test('a sixteen-colour terminal still gets a background-appropriate grey', () => {
  useTheme({ name: 'dark', colors: 16 });
  const dark = statusLine(STATUS);
  useTheme({ name: 'light' });
  const light = statusLine(STATUS);
  useTheme({ colors: 0 });
  assert.ok(dark.includes(`\x1b[${PALETTES[16].dark.grey}m`));
  assert.ok(light.includes(`\x1b[${PALETTES[16].light.grey}m`));
});

test('with colour off the line carries no escapes at all', () => {
  useTheme({ name: 'dark', colors: 0 });
  const line = statusLine(STATUS);
  assert.equal(line, strip(line));
});

test('contextLines counts tool schemas and images, and labels estimate vs measured', () => {
  const lines = contextLines({ messageTokens: 3000, toolTokens: 2000, images: 2, measured: 9000, window: 131072, native: null, messages: 4 }).map(strip);
  assert.match(lines[0], /6\.5k\/131k .*estimate/, '3000 + 2000 + 2 * 768');
  assert.match(lines[1], /tool schemas 2\.0k/);
  assert.match(lines[1], /2 images ~1\.5k \(a guess\)/);
  assert.match(lines[2], /9\.0k\/131k .*measured by the server/);
  assert.equal(contextLines({ messageTokens: 1, toolTokens: 1, window: 100, messages: 1 }).map(strip).filter((l) => /measured/.test(l)).length, 0);
});

import { fitColumns, plainTail } from '../src/ui.js';
import { displayWidth } from '../src/suggest.js';

const cols = (s) => displayWidth(strip(s));

test('fitColumns leaves a line that fits alone', () => {
  assert.equal(fitColumns('hello', 10), 'hello');
  assert.equal(fitColumns('hello', 5), 'hello');
});

test('fitColumns cuts a long line to the width, ending in an ellipsis', () => {
  const out = fitColumns('x'.repeat(200), 40);
  assert.equal(cols(out), 40);
  assert.ok(out.endsWith('…'));
});

test('fitColumns counts wide characters and arrows by display columns', () => {
  for (const line of ['日本語のテキスト'.repeat(10), '—→ '.repeat(60), '😀'.repeat(50), 'á'.repeat(100)]) {
    for (const n of [1, 2, 7, 20, 39]) assert.ok(cols(fitColumns(line, n)) <= n, `${line.slice(0, 6)} @${n}`);
  }
  assert.equal(cols(fitColumns('日本語日本語', 5)), 5);
});

test('fitColumns ignores ANSI escapes when measuring and never cuts inside one', () => {
  const line = `\x1b[36m⠋\x1b[0m \x1b[90m${'word '.repeat(40)}\x1b[0m`;
  const out = fitColumns(line, 30);
  assert.ok(cols(out) <= 30);
  assert.ok(out.endsWith('…\x1b[0m'));
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(strip(out), /\x1b|\[/);
  assert.equal(fitColumns('\x1b[1mhi\x1b[0m', 2), '\x1b[1mhi\x1b[0m');
});

test('plainTail strips escapes, tabs and control characters', () => {
  assert.equal(plainTail('a\tb\x1b[31mred\x1b[0m\rc\x07'), 'a bred c ');
});

test('a live frame with long wide output never exceeds the terminal width', () => {
  const tail = plainTail('5. When the apply succeeds — GitLab **merges the MR** → `main` 日本語 😀\t'.repeat(5));
  for (const width of [20, 40, 80]) {
    const frame = fitColumns(`    \x1b[36m⠋\x1b[0m \x1b[90m0s · 140 lines · →2.1k ctx 2%\x1b[0m  \x1b[90m${tail}\x1b[0m`, width - 1);
    assert.ok(cols(frame) <= width - 1);
  }
});
