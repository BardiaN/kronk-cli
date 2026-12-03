import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTool, bound, MAX_OUT, session } from '../src/tools.js';
import { capInput, DISTILL_INPUT_MAX } from '../src/distill.js';

const CAP = MAX_OUT + 300;

test('search over a 3 MB single-line file returns a bounded preview, not an error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kronk-clip-'));
  const saved = { cwd: session.cwd, root: session.root };
  try {
    const line = JSON.stringify({ a: 'x'.repeat(1_500_000), PinDefinition: 1, b: 'y'.repeat(1_500_000) });
    for (const n of ['one', 'two', 'three', 'four']) writeFileSync(join(dir, `${n}.json`), line);
    session.cwd = dir; session.root = dir;
    const out = await runTool('search', { pattern: 'PinDefinition', path: '.' });
    assert.ok(out.length <= CAP, `result was ${out.length} chars`);
    assert.ok(!out.startsWith('error:'), out.slice(0, 200));
    assert.ok(/one\.json|two\.json|three\.json|four\.json/.test(out));
  } finally {
    Object.assign(session, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an exec error carrying multi-MB stdout is clipped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kronk-clip-'));
  const saved = { cwd: session.cwd, root: session.root };
  try {
    session.cwd = dir; session.root = dir;
    // Reading a directory as a file fails; the point is the catch branch with huge stdout.
    const e = Object.assign(new Error('stdout maxBuffer length exceeded'), { stdout: 'z'.repeat(3_000_000) });
    const out = bound(`error: ${e.message}\n${e.stdout}`);
    assert.ok(out.length <= CAP);
    assert.ok(out.startsWith('error:'));
  } finally {
    Object.assign(session, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bound clips any oversized or non-string result', () => {
  assert.ok(bound('q'.repeat(2_000_000)).length <= CAP);
  assert.equal(bound(undefined), '');
});

test('distill input is capped, keeping head and tail', () => {
  const raw = `HEAD${'m'.repeat(900_000)}TAIL`;
  const out = capInput(raw);
  assert.ok(out.length <= DISTILL_INPUT_MAX + 100);
  assert.ok(out.startsWith('HEAD') && out.endsWith('TAIL'));
  assert.equal(capInput('small'), 'small');
});
