import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { config } from '../src/config.js';
import {
  AGENTS, TASK_TOOL, taskTools, subagentTools, systemFor, runTask,
  setServedModels, resetLimitsCache,
} from '../src/subagent.js';
import { listRuns, readRun } from '../src/tasklog.js';

// Delegating writes a transcript now. Somewhere of our own, never the real one.
config.taskLogDir = mkdtempSync(join(tmpdir(), 'kronk-subagent-'));

const quiet = () => {};

/** A stand-in for runTurn: records how it was called, replies what it is told. */
function stubRun(reply = 'the report') {
  const calls = [];
  const run = async (opts) => {
    calls.push(opts);
    opts.messages.push({ role: 'assistant', content: reply });
    return opts.messages;
  };
  return { run, calls };
}

/**
 * A stand-in for src/client.js's `modelLimits`, so a test that exercises a
 * named model's own limits never opens a real socket — see the comment on
 * `runTask`'s `modelLimits` option for why that matters even when the call
 * would fail harmlessly: nothing here may depend on what, if anything, is
 * listening on the real Kronk port on the machine the suite runs on.
 */
function fakeLimits(byId) {
  const calls = [];
  const fetchLimits = async (id) => { calls.push(id); return byId[id] ?? {}; };
  return { fetchLimits, calls };
}

const names = (tools) => tools.map((t) => t.function.name);

// Neither of these is allowed to leak from one test into the next: a test
// earlier in the file setting the served list or warming the limits cache
// must not change what a later, unrelated test sees.
function resetSubagentState() {
  setServedModels(null);
  resetLimitsCache();
  config.subagentModel = null;
}

test('the task tool exists only at the top level', () => {
  config.subagents = true;
  assert.deepEqual(names(taskTools(0)), ['task']);
  assert.deepEqual(taskTools(1), [], 'a sub-agent cannot be handed the tool that spawns one');
  assert.deepEqual(taskTools(2), []);
});

test('the served list changing rebuilds the task tool definition, not just its enum in place', () => {
  // src/agent.js used to know a `task` call by identity — `tools.includes(TASK_TOOL)`.
  // That broke the moment the definition could be rebuilt mid-session (setServedModels
  // from /model, or here), because a `tools` array captured before the rebuild would
  // hold a reference this module has since replaced. src/agent.js now matches by
  // `function.name` instead; this proves the reference really does change, which is
  // exactly what would have made the old check silently stop recognising delegation.
  setServedModels(['a']);
  const first = taskTools(0)[0];
  setServedModels(['a', 'b']);
  const second = taskTools(0)[0];
  assert.notEqual(first, second, 'a reference captured before the change is stale afterwards');
  assert.equal(first.function.name, 'task');
  assert.equal(second.function.name, 'task');
  resetSubagentState();
});

test('delegation can be turned off entirely', () => {
  config.subagents = false;
  assert.deepEqual(taskTools(0), []);
  config.subagents = true;
});

test('the task tool names every agent it will accept', () => {
  const { parameters } = TASK_TOOL.function;
  assert.deepEqual(parameters.properties.agent.enum, Object.keys(AGENTS));
  assert.deepEqual(parameters.required, ['agent', 'prompt']);
});

test('with nothing served yet, the task tool offers no model parameter at all', () => {
  assert.equal(TASK_TOOL.function.parameters.properties.model, undefined,
    'an enum with no members is not a real choice');
});

test('the model enum is exactly the served list it was given, and model stays optional', () => {
  const served = ['unsloth/Qwen3.6-35B-A3B-UD-Q4_K_M/AGENT', 'stub/small/AGENT'];
  setServedModels(served);
  const { parameters } = TASK_TOOL.function;
  assert.deepEqual(parameters.properties.model.enum, served);
  assert.deepEqual(parameters.required, ['agent', 'prompt'], 'model is never required');
  resetSubagentState();
  assert.equal(TASK_TOOL.function.parameters.properties.model, undefined,
    'clearing the served list puts the tool back to its starting shape');
});

test('explore cannot touch anything', () => {
  const tools = names(subagentTools('explore'));
  assert.deepEqual(tools, ['read_file', 'list_dir', 'search']);
  assert.ok(!tools.includes('edit_file'));
});

test('code can write and run, and neither agent can plan or delegate', () => {
  const code = names(subagentTools('code'));
  assert.ok(code.includes('write_file') && code.includes('edit_file') && code.includes('bash'));
  for (const agent of Object.keys(AGENTS)) {
    const tools = names(subagentTools(agent));
    assert.ok(!tools.includes('set_plan'), `${agent} must not touch the caller's checklist`);
    assert.ok(!tools.includes('task'), `${agent} must not delegate further`);
  }
});

test('the system prompt carries the role rules and the project primer', () => {
  config.projectPrimer = 'PROJECT PRIMER HERE';
  const explore = systemFor('explore');
  assert.match(explore, /only read/);
  assert.match(explore, /PROJECT PRIMER HERE/);
  assert.match(systemFor('code'), /RUN it and fix what breaks/);
  config.projectPrimer = null;
  assert.doesNotMatch(systemFor('explore'), /PROJECT PRIMER HERE/);
});

test('an unknown agent is an error, and nothing runs', async () => {
  const { run, calls } = stubRun();
  const out = await runTask({ agent: 'architect', prompt: 'do a thing' }, { run, out: quiet });
  assert.match(out, /^error: unknown agent "architect"/);
  assert.match(out, /explore/);
  assert.equal(calls.length, 0);
});

test('a task with no prompt is an error, and nothing runs', async () => {
  const { run, calls } = stubRun();
  const out = await runTask({ agent: 'explore', prompt: '   ' }, { run, out: quiet });
  assert.match(out, /^error: task needs a prompt/);
  assert.equal(calls.length, 0);
});

test('only the report comes back — the transcript stays behind', async () => {
  const { run, calls } = stubRun('STATUS: found it in src/sse.js:12');
  const out = await runTask({ agent: 'explore', prompt: 'find the SSE parser' },
    { run, model: 'main-model', out: quiet });

  assert.equal(out, 'STATUS: found it in src/sse.js:12');
  assert.equal(calls.length, 1);
  const opts = calls[0];
  // Two messages in, one report out: whatever it read never reaches the caller.
  assert.equal(opts.messages[0].role, 'system');
  assert.equal(opts.messages[1].content, 'find the SSE parser');
});

test('a sub-agent runs quietly, in its own context, with the caller untouched', async () => {
  const { run, calls } = stubRun();
  config.subagentSteps = 40;
  await runTask({ agent: 'explore', prompt: 'look' }, { run, model: 'main-model', out: quiet });

  const opts = calls[0];
  assert.equal(opts.depth, 1, 'depth 1 is what removes the task tool below it');
  assert.equal(opts.plan, false, "the caller's checklist is not a sub-agent's to clear");
  assert.equal(opts.stream, false);
  assert.equal(opts.mcp, null);
  assert.equal(opts.maxSteps, 40, 'a finite cap: nobody is watching');
  assert.deepEqual(names(opts.tools), ['read_file', 'list_dir', 'search']);
});

test('approval is the caller’s, not the sub-agent’s', async () => {
  const { run, calls } = stubRun();
  const approve = async () => true;
  const grant = async () => 'no';
  await runTask({ agent: 'code', prompt: 'build it' }, { run, approve, grant, out: quiet });
  assert.equal(calls[0].approve, approve, 'delegation is not a way past the user');
  assert.equal(calls[0].grant, grant);
});

test('sub-agents can run on their own model', async () => {
  const { run, calls } = stubRun();
  const { fetchLimits } = fakeLimits({});
  config.subagentModel = 'small-model';
  await runTask({ agent: 'explore', prompt: 'look' },
    { run, model: 'main-model', out: quiet, modelLimits: fetchLimits });
  assert.equal(calls[0].model, 'small-model');

  config.subagentModel = null;
  await runTask({ agent: 'explore', prompt: 'look' }, { run, model: 'main-model', out: quiet });
  assert.equal(calls[1].model, 'main-model');
  resetSubagentState();
});

test('a task naming a model runs on it, overriding config.subagentModel', async () => {
  const { run, calls } = stubRun();
  config.subagentModel = 'small-model';
  await runTask({ agent: 'explore', prompt: 'look', model: 'big-model' },
    { run, model: 'main-model', out: quiet });
  assert.equal(calls[0].model, 'big-model', "the task's own choice wins over the session default");
  resetSubagentState();
});

test('a task naming nothing falls back to config.subagentModel, then to the main model', async () => {
  const { run, calls } = stubRun();
  config.subagentModel = 'small-model';
  await runTask({ agent: 'explore', prompt: 'look' }, { run, model: 'main-model', out: quiet });
  assert.equal(calls[0].model, 'small-model');

  config.subagentModel = null;
  await runTask({ agent: 'explore', prompt: 'look' }, { run, model: 'main-model', out: quiet });
  assert.equal(calls[1].model, 'main-model', 'nothing configured at all — the session’s own model');
  resetSubagentState();
});

test('a named model is trusted as-is when nothing has ever told runTask what is served', async () => {
  // No `setServedModels` anywhere in this file up to here — every other test
  // in this suite builds `runTask` exactly this way, by hand, and none of
  // them boots. A named model must still work in that shape, the same as
  // `model` and `config.subagentModel` already do without validation.
  const { run, calls } = stubRun();
  await runTask({ agent: 'explore', prompt: 'look', model: 'anything-at-all' },
    { run, model: 'main-model', out: quiet });
  assert.equal(calls[0].model, 'anything-at-all');
});

test('once the served list is known, a task can only land on something in it', async () => {
  setServedModels(['big/model/AGENT', 'small/model/AGENT']);
  const { run, calls } = stubRun();
  await runTask({ agent: 'explore', prompt: 'look', model: 'small/model' },
    { run, model: 'main-model', out: quiet });
  assert.equal(calls[0].model, 'small/model/AGENT', 'substring resolved against the served list, /AGENT preferred');
  resetSubagentState();
});

test('a named model that is not served falls back to the default, with a note, rather than failing the task', async () => {
  setServedModels(['big/model/AGENT']);
  const { run, calls } = stubRun('found it');
  const lines = [];
  const out = await runTask({ agent: 'explore', prompt: 'look', model: 'nonexistent/model' },
    { run, model: 'main-model', out: (l) => lines.push(l) });

  // The task still ran, on the fallback, not the error path used for an
  // unknown agent — there is nothing the delegating model could have done
  // differently, since the name came straight from the enum it was offered.
  assert.equal(calls[0].model, 'main-model');
  assert.match(out, /^note: "nonexistent\/model" is not being served/, 'the caller is told, in the tool result it reads');
  assert.match(out, /found it/, 'and still gets the report');
  assert.ok(lines.some((l) => /not being served/.test(l)), 'and so is anyone watching the screen');
  resetSubagentState();
});

test('a sub-agent that reports nothing says so', async () => {
  const { run } = stubRun('   ');
  const out = await runTask({ agent: 'explore', prompt: 'look' }, { run, out: quiet });
  assert.match(out, /^error: the sub-agent finished without reporting anything/);
});

test('the report is printed, bounded, and handed back whole', async () => {
  const body = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
  const { run } = stubRun(body);
  const lines = [];
  const out = await runTask({ agent: 'explore', prompt: 'look' },
    { run, out: (l) => lines.push(l) });

  assert.equal(out, body, 'the model receives every line');
  assert.ok(lines.length < 40, 'the screen does not');
  assert.ok(lines.some((l) => l.includes('more lines')), 'and says how many it hid');
});

test('the named model’s own window and output cap reach run, not the session’s', async () => {
  const { run, calls } = stubRun();
  config.contextWindow = 131072;
  config.maxTokens = 16384;
  const { fetchLimits } = fakeLimits({
    'small-model': { configured: 32768, maxTokens: 4096 },
  });
  await runTask({ agent: 'explore', prompt: 'look', model: 'small-model' },
    { run, model: 'main-model', out: quiet, modelLimits: fetchLimits });
  assert.equal(calls[0].window, 32768, 'compacting a 32k sub-agent at 85% of 131k never fires');
  assert.equal(calls[0].maxTokens, 4096);

  // No named model, and no config.subagentModel: it is the session's own
  // model, so no lookup happens at all — the session's limits are used
  // directly, exactly as before this feature existed.
  await runTask({ agent: 'explore', prompt: 'look' },
    { run, model: 'main-model', out: quiet, modelLimits: fetchLimits });
  assert.equal(calls[1].window, 131072);
  assert.equal(calls[1].maxTokens, 16384);
  resetSubagentState();
});

test('modelLimits is asked once per distinct model, however many tasks run on it', async () => {
  const { fetchLimits, calls: fetched } = fakeLimits({
    'model-a': { configured: 8192, maxTokens: 2048 },
    'model-b': { configured: 16384, maxTokens: 2048 },
  });
  const { run } = stubRun();
  await runTask({ agent: 'explore', prompt: 'one', model: 'model-a' },
    { run, model: 'main-model', out: quiet, modelLimits: fetchLimits });
  await runTask({ agent: 'explore', prompt: 'two', model: 'model-a' },
    { run, model: 'main-model', out: quiet, modelLimits: fetchLimits });
  await runTask({ agent: 'explore', prompt: 'three', model: 'model-b' },
    { run, model: 'main-model', out: quiet, modelLimits: fetchLimits });

  assert.deepEqual(fetched, ['model-a', 'model-b'], 'the second run on model-a used the cache');
  resetSubagentState();
});

test('the model that actually ran is on the opening line and in the run record', async () => {
  const { run } = stubRun('found it');
  const lines = [];
  await runTask({ agent: 'explore', prompt: 'look', model: 'unsloth/big-one/AGENT' },
    { run, model: 'main-model', out: (l) => lines.push(l) });

  assert.match(lines[0], /big-one\/AGENT/,
    'residency is the real cost of picking a model — this is where it is paid, and named');
  const saved = listRuns().at(-1);
  assert.equal(saved.model, 'unsloth/big-one/AGENT',
    '/tasks can only explain a slow run afterwards if the record says which model it was on');
});

test('a run is framed on screen: which agent, and what it cost', async () => {
  const { run } = stubRun('found it');
  const lines = [];
  await runTask({ agent: 'explore', prompt: 'which tools need approval, and where is that decided' },
    { run, out: (l) => lines.push(l) });

  const open = lines[0];
  assert.match(open, /explore/, 'two delegated runs in a row are otherwise indistinguishable');
  assert.match(open, /which tools need approval/);

  const close = lines.at(-1);
  assert.match(close, /step/);
  assert.match(close, /\d+\.\ds|\dm\ds/, 'and how long it took');
  assert.match(close, /\/tasks \d+ for the transcript/,
    'the report on screen is bounded — this is how you reach the rest');
});

test('a long prompt is cut on the opening line and whole in the transcript', async () => {
  const prompt = `trace ${'x'.repeat(200)} home`;
  const { run } = stubRun('done');
  const lines = [];
  await runTask({ agent: 'explore', prompt }, { run, out: (l) => lines.push(l) });

  assert.ok(lines[0].length < 120, 'the line stays a line');
  assert.match(lines[0], /…/);
  assert.equal(listRuns().at(-1).prompt, prompt, 'nothing is lost on disk');
});

test('the transcript holds what the caller never sees', async () => {
  const calls = [];
  const run = async (opts) => {
    calls.push(opts);
    opts.messages.push({ role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: '{"path":"src/sse.js"}' } }] });
    opts.messages.push({ role: 'tool', content: 'THE WHOLE FILE' });
    opts.onStep?.(opts.messages, 1);
    opts.messages.push({ role: 'assistant', content: 'it is at src/sse.js:12' });
    return opts.messages;
  };

  const report = await runTask({ agent: 'explore', prompt: 'find the parser' }, { run, out: quiet });
  assert.equal(report, 'it is at src/sse.js:12', 'one report to the caller');

  const saved = readRun(listRuns().at(-1).n);
  assert.equal(saved.steps, 1);
  assert.ok(JSON.stringify(saved.messages).includes('THE WHOLE FILE'),
    'and everything it read on the file, where the window does not pay for it');
  assert.equal(saved.report, 'it is at src/sse.js:12');
});

test('a sub-agent that throws still leaves its transcript and still says where', async () => {
  const run = async (opts) => {
    opts.messages.push({ role: 'assistant', content: '', tool_calls: [{ function: { name: 'bash', arguments: '{}' } }] });
    opts.messages.push({ role: 'tool', content: 'got this far' });
    opts.onStep?.(opts.messages, 1);
    throw new Error('connection reset');
  };
  const lines = [];
  await assert.rejects(
    () => runTask({ agent: 'code', prompt: 'reproduce it' }, { run, out: (l) => lines.push(l) }),
    /connection reset/);

  const saved = readRun(listRuns().at(-1).n);
  assert.equal(saved.steps, 1);
  assert.ok(JSON.stringify(saved.messages).includes('got this far'), 'the run that died is the one worth reading');
  assert.match(lines.at(-1), new RegExp(`/tasks ${saved.n} for the transcript`),
    'and the user is told how to read it');
  assert.doesNotMatch(lines.at(-1), /task-\d+\.json/,
    'by the command, not by an absolute path under the temp dir');
});

test('with transcripts off the run is still framed, just not recorded', async () => {
  config.taskLog = false;
  const { run } = stubRun('done');
  const lines = [];
  await runTask({ agent: 'explore', prompt: 'look' }, { run, out: (l) => lines.push(l) });
  config.taskLog = true;

  assert.match(lines[0], /explore/);
  assert.doesNotMatch(lines.at(-1), /\.json/, 'nothing to point at');
  assert.match(lines.at(-1), /step/, 'but still what it cost');
});

/** A pane that records instead of drawing, standing in for a terminal. */
function fakePane() {
  const fed = [];
  const p = {
    enabled: true, fed, closed: 0, steps: [],
    open() { fed.push('[open]'); },
    line(l) { fed.push(l); },
    step(n) { p.steps.push(n); },
    collapse() {},
    close() { p.closed += 1; },
    shield: (fn) => fn && (async (...a) => { fed.push('[shield]'); return fn(...a); }),
  };
  return p;
}

test('the pane is told which model the run is on, so its header can name it', async () => {
  const { run } = stubRun('done');
  const seen = [];
  const pane = fakePane();
  await runTask({ agent: 'explore', prompt: 'look', model: 'unsloth/big-one/AGENT' }, {
    run, model: 'main-model', out: quiet,
    pane: (opts) => { seen.push(opts); return pane; },
  });
  assert.equal(seen[0].model, 'unsloth/big-one/AGENT',
    'src/pane.js renders this into the box header — see livePane’s label');
});

test('on a terminal the run goes into the pane, not into the conversation', async () => {
  const { run, calls } = stubRun('it is at src/sse.js:12');
  const lines = [];
  const pane = fakePane();
  await runTask({ agent: 'explore', prompt: 'find it' },
    { run, out: (l) => lines.push(l), pane: () => pane });

  // Everything the sub-agent prints is the pane's, and the pane throws it away.
  calls[0].out('1/40 ⚙ read src/sse.js');
  assert.ok(pane.fed.includes('1/40 ⚙ read src/sse.js'));
  assert.ok(!lines.some((l) => l.includes('read src/sse.js')),
    'the scrollback never sees a step of someone else\'s work');

  // What is left is the answer and the line that says where the rest went.
  assert.ok(lines.some((l) => l.includes('it is at src/sse.js:12')), 'the report still prints');
  assert.match(lines.at(-1), /\/tasks \d+ for the transcript/);
  assert.ok(!lines.some((l) => l.includes('┌')), 'and no opening frame, because the box was one');
});

test('the pane is wiped before the report lands, and closed even when the run throws', async () => {
  const pane = fakePane();
  const lines = [];
  await runTask({ agent: 'explore', prompt: 'find it' },
    { run: stubRun('done').run, out: (l) => lines.push(l), pane: () => pane });
  assert.ok(pane.closed >= 1, 'closed on the way out');

  const pane2 = fakePane();
  await assert.rejects(() => runTask({ agent: 'code', prompt: 'reproduce' }, {
    run: async () => { throw new Error('connection reset'); },
    out: quiet, pane: () => pane2,
  }), /connection reset/);
  assert.equal(pane2.closed, 1, 'and closed from the `finally` when it dies — a box left drawn is a hang');
});

test('the sub-agent is silenced under a pane, because the pane is the live view', async () => {
  const { run, calls } = stubRun('done');
  await runTask({ agent: 'explore', prompt: 'look' }, { run, out: quiet, pane: () => fakePane() });
  assert.equal(calls[0].quiet, true);

  const plain = stubRun('done');
  await runTask({ agent: 'explore', prompt: 'look' }, { run: plain.run, out: quiet });
  assert.equal(plain.calls[0].quiet, false, 'and not silenced when there is no pane to fight with');
});

test('approval still stops the run, and the pane gets out of its way', async () => {
  const { run, calls } = stubRun('done');
  const pane = fakePane();
  const asked = [];
  await runTask({ agent: 'code', prompt: 'change it' }, {
    run, out: quiet, pane: () => pane,
    approve: async (name) => { asked.push(name); return false; },
    grant: async () => 'no',
  });

  assert.equal(await calls[0].approve('write_file'), false, 'a refusal is still a refusal');
  assert.deepEqual(asked, ['write_file'], 'and it still reaches the user');
  assert.ok(pane.fed.includes('[shield]'), 'having wiped the box first');
  assert.equal(await calls[0].grant('gh', ['~/.config/gh']), 'no');
});

test('step numbers reach the pane header as well as the transcript', async () => {
  const run = async (opts) => {
    opts.onStep?.(opts.messages, 4);
    opts.messages.push({ role: 'assistant', content: 'done' });
    return opts.messages;
  };
  const pane = fakePane();
  await runTask({ agent: 'explore', prompt: 'look' }, { run, out: quiet, pane: () => pane });
  assert.deepEqual(pane.steps, [4]);
});

test('a task naming a model the tool leaves out cannot land on it, unless an override opts it in', async () => {
  const { resetProfiles } = await import('../src/profiles.js');
  const profiles = await import('../src/profiles.js');
  resetProfiles();
  const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/models/${n}.json`, import.meta.url), 'utf8'));
  const by = { 'tiny/m': fx('coder-1.5b'), 'ok/m': fx('qwen38-dense') };
  await profiles.refreshProfiles(Object.keys(by), {
    details: async () => [],
    fetchDetail: async (id) => ({ ...by[id], id }),
  });
  const run1 = async (want) => {
    const { run, calls } = stubRun();
    const out = await runTask({ agent: 'explore', prompt: 'look', model: want }, { run, model: 'main-model', out: quiet });
    return { out, model: calls[0].model };
  };
  setServedModels(['tiny/m', 'ok/m']);
  const r = await run1('tiny/m');
  assert.equal(r.model, 'main-model');
  assert.match(r.out, /^note: "tiny\/m" is not suited/);
  assert.equal((await run1('ok/m')).model, 'ok/m');

  config.models = { 'tiny/m': { tags: ['code'] } };
  setServedModels(['tiny/m', 'ok/m']);
  assert.equal((await run1('tiny/m')).model, 'tiny/m');
  config.models = {};
  resetProfiles();
  resetSubagentState();
});
