import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { runTurn } from '../src/agent.js';
import { TOOLS, NEEDS_APPROVAL } from '../src/tools.js';
import { READ_ONLY } from '../src/batch.js';
import {
  PLAN_TOOLS, planPhaseAllows, planPhaseTools, parsePlanCommand, parsePlanAnswer, implementPrompt, planPrompt,
} from '../src/planmode.js';
import { startStub } from './fixtures/kronk-stub.js';

test('the planning phase allows exactly the read-only tools and set_plan', () => {
  assert.deepEqual([...PLAN_TOOLS].sort(), [...READ_ONLY, 'set_plan'].sort());
  for (const name of [...NEEDS_APPROVAL, 'bash_output', 'task', 'srv__create_issue', 'nope']) {
    assert.equal(planPhaseAllows(name), false, name);
  }
  const offered = planPhaseTools(TOOLS).map((t) => t.function.name);
  assert.deepEqual(offered.sort(), [...PLAN_TOOLS].sort());
});

test('parsePlanCommand reads the task, and only /plan', () => {
  assert.equal(parsePlanCommand('/plan add a flag'), 'add a flag');
  assert.equal(parsePlanCommand('/plan'), '');
  assert.equal(parsePlanCommand('/planet x'), null);
  assert.equal(parsePlanCommand('plan x'), null);
});

test('parsePlanAnswer: y keeps, c clears, anything else cancels', () => {
  assert.equal(parsePlanAnswer(' Y '), 'keep');
  assert.equal(parsePlanAnswer('c'), 'clear');
  for (const a of ['', 'n', 'yes please', undefined]) assert.equal(parsePlanAnswer(a), 'cancel', String(a));
});

test('the implementation message carries the task and the plan', () => {
  const m = implementPrompt('add a flag', [{ text: 'edit argv.js' }, { text: 'add a test' }]);
  assert.match(m, /add a flag/);
  assert.match(m, /1\. edit argv\.js\n2\. add a test/);
  assert.match(planPrompt('x'), /set_plan/);
});

test('in the planning phase a write_file call is refused even under --auto', async () => {
  const stub = await startStub({
    ids: ['stub/M/AGENT'],
    turns: [
      { calls: [{ name: 'write_file', args: { path: 'planmode-must-not-exist.txt', content: 'x' } }] },
      { text: 'done' },
    ],
  });
  const saved = [config.baseUrl, console.log];
  config.baseUrl = stub.url;
  console.log = () => {};
  const messages = [{ role: 'system', content: 's' }, { role: 'user', content: 'plan it' }];
  let approved = 0;
  try {
    await runTurn({
      messages, model: 'stub/M/AGENT', auto: true, only: PLAN_TOOLS,
      approve: async () => { approved += 1; return true; },
    });
  } finally {
    [config.baseUrl, console.log] = saved;
    stub.close();
  }
  const tool = messages.find((m) => m.role === 'tool');
  assert.match(tool.content, /not available while planning/);
  assert.equal(approved, 0);
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync('planmode-must-not-exist.txt'), false);
});

test('plan items are neutralised: escapes, newlines, length', async () => {
  const { setPlan, plan, MAX_ITEM_CHARS } = await import('../src/plan.js');
  const { planText } = await import('../src/planmode.js');
  setPlan([
    { text: 'edit README\n\x1b[1A\x1b[2K\rrefactor docs' },
    { text: 'hide\x1b[8m this \x1b]0;title\x07 \u009b2J ok\ttab' },
    { text: 'x'.repeat(1000) },
  ]);
  const [a, b, c3] = plan().map((i) => i.text);
  assert.equal(a, 'edit README refactor docs');
  assert.equal(b, 'hide this ok tab');
  assert.equal(c3.length, MAX_ITEM_CHARS);
  assert.doesNotMatch(planText(plan()) + implementPrompt('t', plan()).split('Task: t')[1].split('Start by')[0],
    /[\x00-\x09\x0b-\x1f\x7f-\x9f]/); // eslint-disable-line no-control-regex
  assert.match(implementPrompt('t', plan()), /1\. edit README refactor docs/);
  assert.match(setPlan([{ text: 'y'.repeat(500) }]), /cut to 300/);
});

test('the planning phase reports nothing as unfinished and carries no "keep working" snapshot', async () => {
  const stub = await startStub({
    ids: ['stub/M/AGENT'],
    turns: [
      { tool: ['set_plan', { items: [{ text: 'a' }, { text: 'b' }] }] },
      { text: 'planned' },
    ],
  });
  const saved = [config.baseUrl, console.log];
  config.baseUrl = stub.url;
  const lines = [];
  console.log = () => {};
  const messages = [{ role: 'system', content: 's' }, { role: 'user', content: 'plan it' }];
  try {
    await runTurn({ messages, model: 'stub/M/AGENT', auto: false, only: PLAN_TOOLS, out: (l) => lines.push(l) });
  } finally {
    [config.baseUrl, console.log] = saved;
    stub.close();
  }
  assert.ok(!lines.some((l) => /not finished/.test(l)), lines.join('\n'));
  const tool = messages.find((m) => m.role === 'tool');
  assert.ok(tool, 'set_plan ran');
  assert.doesNotMatch(tool.content, /Keep working through/);
});
