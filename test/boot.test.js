import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { config, DEFAULT_MODEL } from '../src/config.js';
import { pickDefault, ensureLoaded } from '../src/boot.js';
import { startStub } from './fixtures/kronk-stub.js';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('../src/index.js', import.meta.url));
const OTHER = 'stub/Other-Q4/AGENT';

/** Point the module-level config at a stub for one test, then put it back. */
async function against(stub, model, fn) {
  const saved = { baseUrl: config.baseUrl, model: config.model };
  config.baseUrl = stub.url;
  config.model = model;
  const log = [];
  try {
    const id = await ensureLoaded(await modelsOf(stub), (m) => log.push(m));
    return { id, log: log.join('\n') };
  } finally {
    Object.assign(config, saved);
    stub.close();
    if (fn) fn();
  }
}

const modelsOf = async (stub) =>
  (await (await fetch(`${stub.url}/models`)).json()).data.map((m) => m.id);

test('pickDefault prefers an /AGENT profile and ignores non-chat models', () => {
  assert.equal(pickDefault(['a/b', 'a/b/AGENT']), 'a/b/AGENT');
  assert.equal(pickDefault(['x/Qwen3-Embedding-0.6B', 'x/chat']), 'x/chat');
  assert.equal(pickDefault([]), null);
});

test('a resident model is left alone — no load request at all', async () => {
  const stub = await startStub({ ids: [DEFAULT_MODEL], resident: [DEFAULT_MODEL] });
  const { id } = await against(stub, DEFAULT_MODEL);
  assert.equal(id, DEFAULT_MODEL);
  assert.deepEqual(stub.chat, [], 'a model already in the pool must not be reloaded');
});

test('a cold model is admitted with the cheapest possible completion', async () => {
  const stub = await startStub({ ids: [DEFAULT_MODEL], resident: [] });
  const { id, log } = await against(stub, DEFAULT_MODEL);

  assert.equal(id, DEFAULT_MODEL);
  assert.equal(stub.chat.length, 1, 'exactly one warm-up request');
  const [warmUp] = stub.chat;
  assert.equal(warmUp.model, DEFAULT_MODEL);
  assert.equal(warmUp.max_completion_tokens, 1, 'the reply is discarded, so ask for one token');
  assert.equal(warmUp.enable_thinking, false, 'reasoning would only slow the load down');
  assert.ok(!warmUp.stream, 'nothing is rendered, so nothing needs streaming');
  assert.match(log, /loaded/);
});

test('a model that will not fit falls back to the default', async () => {
  const stub = await startStub({
    ids: [OTHER, DEFAULT_MODEL],
    fail: { [OTHER]: 507 },
  });
  const { id, log } = await against(stub, OTHER);

  assert.equal(id, DEFAULT_MODEL, 'the fallback must be the one left selected');
  assert.match(log, /failed to load/);
  assert.match(log, /fallback/);
  assert.deepEqual(stub.chat.map((c) => c.model), [OTHER, DEFAULT_MODEL]);
});

test('a fallback already in the pool is used without loading anything', async () => {
  const stub = await startStub({
    ids: [OTHER, DEFAULT_MODEL],
    resident: [DEFAULT_MODEL],
    fail: { [OTHER]: 507 },
  });
  const { id } = await against(stub, OTHER);

  assert.equal(id, DEFAULT_MODEL);
  assert.deepEqual(stub.chat.map((c) => c.model), [OTHER], 'only the doomed first attempt');
});

test('every candidate is tried once, and a total failure is not fatal', async () => {
  const stub = await startStub({
    ids: [OTHER, DEFAULT_MODEL],
    fail: { [OTHER]: 507, [DEFAULT_MODEL]: 507 },
  });
  const { id } = await against(stub, OTHER);

  assert.equal(id, OTHER, 'the original pick stands so the first turn reports the real error');
  const tried = stub.chat.map((c) => c.model);
  assert.deepEqual(tried, [...new Set(tried)], 'no id is attempted twice');
  assert.deepEqual(new Set(tried), new Set([OTHER, DEFAULT_MODEL]));
});

/**
 * Run the CLI itself against a stub, with a throwaway HOME so ~/.kronk-cli.json
 * cannot interfere — or, when `rc` is given, so it is the only thing that can.
 */
async function cli(stub, args, { env: extra = {}, rc = null } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'kronk-home-'));
  if (rc) writeFileSync(join(home, '.kronk-cli.json'), JSON.stringify(rc));
  // Inherited settings are cleared first, then `extra` applied, so a test can
  // set one of them without the developer's own environment overriding it.
  const env = { ...process.env, KRONK_URL: stub.url, HOME: home, USERPROFILE: home, NO_COLOR: '1' };
  delete env.KRONK_MODEL;
  delete env.KRONK_WARM;
  delete env.KRONK_NO_THINK;
  delete env.KRONK_PRESERVE_THINKING;
  Object.assign(env, extra);
  // stdin must be closed, not merely idle: with an open pipe the CLI waits on
  // it for piped context and the test would hang instead of failing.
  return run(process.execPath, [CLI, '--no-context', ...args],
    { env, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
}

test('the CLI preloads before the first turn, and --no-warm skips it', async (t) => {
  const ids = [OTHER];

  const warms = await startStub({ ids });
  const on = await cli(warms, ['hello']);
  warms.close();
  assert.match(on.stdout, /STUB_OK/);
  assert.match(on.stderr, /loaded/, 'the wait is announced rather than silent');
  assert.deepEqual(warms.chat.map((c) => Boolean(c.stream)), [false, true],
    'a warm-up, then the real streamed turn');

  const cold = await startStub({ ids });
  const off = await cli(cold, ['--no-warm', 'hello']);
  cold.close();
  assert.match(off.stdout, /STUB_OK/, '--no-warm still answers');
  assert.doesNotMatch(off.stderr, /loaded/);
  assert.deepEqual(cold.chat.map((c) => Boolean(c.stream)), [true],
    'no warm-up: the first real turn pays the load');
  t.diagnostic(`with warm-up: ${warms.chat.length} requests, without: ${cold.chat.length}`);
});

// ---- preserve_thinking ------------------------------------------------
//
// The chat template renders an earlier assistant turn's <think> block only
// while no newer user message exists — unless `preserve_thinking` pins it. The
// agent has to send that on every request of a turn, or the prefix moves under
// the server's cache the moment the user types again.

/** The conditional the Qwen3.6 template guards its think blocks with. */
const SUPPORTS = '{%- if (preserve_thinking is defined and preserve_thinking is true) %}';
const NO_SUPPORT = '{%- for message in messages %}{{ message.content }}{%- endfor %}';

/** The streamed turns only: the warm-up is a separate, deliberately bare request. */
const turnsOf = (stub) => stub.chat.filter((b) => b.stream);
const pinned = (b) => b.chat_template_kwargs?.preserve_thinking;

test('a template that declares preserve_thinking gets it on every turn', async () => {
  const stub = await startStub({ ids: [OTHER], template: SUPPORTS });
  const out = await cli(stub, ['hello']);
  stub.close();

  assert.match(out.stdout, /STUB_OK/);
  const turns = turnsOf(stub);
  assert.equal(turns.length, 1);
  for (const body of turns) assert.equal(pinned(body), true);

  const [warmUp] = stub.chat.filter((b) => !b.stream);
  assert.ok(warmUp, 'the warm-up still happens');
  assert.ok(!('chat_template_kwargs' in warmUp),
    'a throwaway one-token load has no thinking to preserve');
});

test('a template without preserve_thinking is not sent the field speculatively', async () => {
  const stub = await startStub({ ids: [OTHER], template: NO_SUPPORT });
  const out = await cli(stub, ['hello']);
  stub.close();

  assert.match(out.stdout, /STUB_OK/);
  for (const body of stub.chat) assert.ok(!('chat_template_kwargs' in body));
});

test('KRONK_PRESERVE_THINKING=false and the config-file key both suppress it', async () => {
  const viaEnv = await startStub({ ids: [OTHER], template: SUPPORTS });
  const a = await cli(viaEnv, ['hello'], { env: { KRONK_PRESERVE_THINKING: 'false' } });
  viaEnv.close();
  assert.match(a.stdout, /STUB_OK/);
  for (const body of viaEnv.chat) assert.ok(!('chat_template_kwargs' in body), 'env off');

  const viaFile = await startStub({ ids: [OTHER], template: SUPPORTS });
  const b = await cli(viaFile, ['hello'], { rc: { preserveThinking: false } });
  viaFile.close();
  assert.match(b.stdout, /STUB_OK/);
  for (const body of viaFile.chat) assert.ok(!('chat_template_kwargs' in body), 'rc off');

  const dflt = await startStub({ ids: [OTHER], template: SUPPORTS });
  await cli(dflt, ['hello']);
  dflt.close();
  assert.equal(pinned(turnsOf(dflt)[0]), true, 'on unless something turns it off');
});

test('--no-think leaves nothing to preserve, so the field is not sent', async () => {
  const stub = await startStub({ ids: [OTHER], template: SUPPORTS });
  const out = await cli(stub, ['--no-think', 'hello']);
  stub.close();

  assert.match(out.stdout, /STUB_OK/);
  const [turn] = turnsOf(stub);
  assert.equal(turn.enable_thinking, false);
  assert.ok(!('chat_template_kwargs' in turn));
});

test('a failed template lookup is inert: the session runs, the field is not guessed', async () => {
  const stub = await startStub({ ids: [OTHER], template: SUPPORTS, modelInfoStatus: 500 });
  const out = await cli(stub, ['hello']);
  stub.close();

  assert.match(out.stdout, /STUB_OK/, 'detection failing must not stop the turn');
  const [turn] = turnsOf(stub);
  assert.equal(turn.model, OTHER);
  assert.equal(turn.stream, true);
  assert.ok(Array.isArray(turn.messages) && turn.messages.length >= 2, 'body still well formed');
  for (const body of stub.chat) assert.ok(!('chat_template_kwargs' in body));
});

// ---- sampling override note --------------------------------------------
//
// `/kronk/models/{id}` carries both halves in one response: the model's own
// GGUF sampling metadata (strings) and the effective sampling-parameters a
// profile may have overridden (numbers). The pure comparison itself is
// covered directly in test/client.test.js — these drive the whole CLI to
// prove the boot path wires it up: printed once, under the banner, grey,
// and only where the banner itself appears.

/**
 * Drive the CLI's truly interactive path: no inline prompt, stdin already at
 * EOF. `execFile` (what `cli()` above uses) does not actually honour a
 * `stdio` override on its own child — its stdin stays an open pipe no matter
 * what is asked for, so `cli()` can only ever reach one-shot mode. `spawn`
 * does honour it: stdin hits EOF immediately, `rl.question()` rejects with
 * nothing to wait on, and the process exits on its own — same env setup as
 * `cli()`, just launched directly.
 */
function interactive(stub, args = [], { env: extra = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'kronk-home-'));
  const env = { ...process.env, KRONK_URL: stub.url, HOME: home, USERPROFILE: home, NO_COLOR: '1' };
  delete env.KRONK_MODEL;
  delete env.KRONK_WARM;
  delete env.KRONK_NO_THINK;
  delete env.KRONK_PRESERVE_THINKING;
  Object.assign(env, extra);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, '--no-context', '--no-warm', ...args],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`interactive CLI did not exit on EOF; stdout so far:\n${stdout}`));
    }, 10_000);
    child.on('exit', () => { clearTimeout(timer); resolve({ stdout, stderr }); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

test('a profile that overrides the model prints exactly one grey note line', async () => {
  const stub = await startStub({
    ids: [OTHER],
    samplingMetadata: {
      'general.sampling.temp': '1', 'general.sampling.top_k': '20', 'general.sampling.top_p': '0.95',
    },
    samplingParameters: { temperature: 0.6, top_k: 20, top_p: 0.95 },
  });
  const out = await interactive(stub);
  stub.close();

  assert.match(out.stdout, /note {5}profile overrides the model's own sampling:/);
  assert.match(out.stdout, /temperature 0\.6 \(model recommends 1\)/);
  assert.ok(!/top_k|top_p/.test(out.stdout), 'only the parameter that actually differs is named');
  assert.equal((out.stdout.match(/profile overrides the model's own sampling/g) ?? []).length, 1,
    'one line however many parameters disagree');
});

test('two disagreeing parameters still produce a single line, not one each', async () => {
  const stub = await startStub({
    ids: [OTHER],
    samplingMetadata: {
      'general.sampling.temp': '1', 'general.sampling.top_k': '20', 'general.sampling.top_p': '0.95',
    },
    samplingParameters: { temperature: 0.6, top_k: 10, top_p: 0.95 },
  });
  const out = await interactive(stub);
  stub.close();

  assert.equal((out.stdout.match(/^ {2}note/gm) ?? []).length, 1, 'exactly one note line');
  assert.match(out.stdout, /temperature 0\.6 \(model recommends 1\)/);
  assert.match(out.stdout, /top_k 10 \(model recommends 20\)/);
});

test('a profile that matches the model produces no note line', async () => {
  const stub = await startStub({
    ids: [OTHER],
    samplingMetadata: {
      'general.sampling.temp': '1', 'general.sampling.top_k': '20', 'general.sampling.top_p': '0.95',
    },
    samplingParameters: { temperature: 1, top_k: 20, top_p: 0.95 },
  });
  const out = await interactive(stub);
  stub.close();

  assert.ok(!/note.*sampling/.test(out.stdout), 'values agree — nothing to say');
});

test('a model with no sampling metadata at all produces no note line', async () => {
  const stub = await startStub({
    ids: [OTHER],
    samplingParameters: { temperature: 0.6, top_k: 10, top_p: 0.5 },
  });
  const out = await interactive(stub);
  stub.close();

  assert.ok(!/note.*sampling/.test(out.stdout), 'no metadata to compare against is normal, not a warning');
});

test('a failing /kronk/models/{id} produces no note line and the session still proceeds', async () => {
  const stub = await startStub({
    ids: [OTHER],
    modelInfoStatus: 500,
    samplingMetadata: { 'general.sampling.temp': '1' },
    samplingParameters: { temperature: 0.6 },
  });
  const out = await interactive(stub);
  stub.close();

  assert.ok(!/note.*sampling/.test(out.stdout), 'the endpoint failing must not be mistaken for a difference');
  // boot() must not throw or hang on the 500: the banner and the line after
  // it (sandbox) both still print, and the session reaches the prompt.
  assert.match(out.stdout, /kronk-cli/);
  assert.match(out.stdout, /sandbox/);
});

test('one-shot mode prints nothing extra: the note follows the banner, and one-shot has no banner', async () => {
  const stub = await startStub({
    ids: [OTHER],
    samplingMetadata: { 'general.sampling.temp': '1' },
    samplingParameters: { temperature: 0.6 },
  });
  const out = await cli(stub, ['--no-warm', 'hello']);
  stub.close();

  assert.match(out.stdout, /STUB_OK/);
  assert.ok(!/note|sampling|kronk-cli/.test(out.stdout),
    'one-shot mode prints only the answer — no banner, no note line');
});

test('every request of a tool loop carries it, not only the first', async (t) => {
  const stub = await startStub({
    ids: [OTHER],
    template: SUPPORTS,
    turns: [
      { tool: ['list_dir', { path: '.' }] },
      { tool: ['list_dir', { path: 'src' }] },
      { text: 'STUB_OK' },
    ],
  });
  const out = await cli(stub, ['look around']);
  stub.close();

  assert.match(out.stdout, /STUB_OK/);
  const turns = turnsOf(stub);
  assert.equal(turns.length, 3, 'two tool steps and a final answer');
  assert.deepEqual(turns.map(pinned), [true, true, true]);
  assert.ok(turns[2].messages.some((m) => m.role === 'tool'),
    'the later requests really are follow-ups, not repeats of the first');
  t.diagnostic(`tool-loop requests: ${turns.length}`);
});

// ---- a delegated task naming its own model (issue #84) -----------------
//
// Everything else in this file drives one model end to end; this is the one
// behaviour that only exists once boot() has wired the served list into the
// task tool's enum, the model has dispatched a `task` call naming one of
// those ids, and src/subagent.js has resolved and requested it for real —
// no unit test can see all three links at once. Skips rather than fails if
// nothing is actually reachable, the same convention CONTRIBUTING.md
// describes for "starts and fails cleanly with no server running": this
// suite already runs entirely against a local HTTP stub, never a real
// Kronk, so the guard is `startStub` itself refusing to listen rather than
// a live-server check — see the try/catch below.

test('the model definition the CLI offers names every served model, and a task can pick one', async (t) => {
  let stub;
  try {
    stub = await startStub({
      ids: [DEFAULT_MODEL, OTHER],
      turns: [
        { tool: ['task', { agent: 'explore', prompt: 'find the SSE parser', model: 'Other-Q4' }] },
        { text: 'STATUS: found it in src/sse.js:12' },
        { text: 'STUB_OK' },
      ],
    });
  } catch (e) {
    t.skip(`no local port available for the stub: ${e.message}`);
    return;
  }
  const out = await cli(stub, ['find the parser and report back']);
  stub.close();

  assert.match(out.stdout, /STUB_OK/, 'the main turn still finished');

  // The tool definition offered on the first real turn (the warm-up ahead of
  // it carries no tools at all) already names both served ids — this is
  // `setServedModels(chatModels(ids))` in boot(), reaching the wire.
  const [firstTurn] = stub.chat.filter((b) => b.stream);
  const offered = firstTurn.tools.find((tl) => tl.function.name === 'task');
  assert.deepEqual(offered.function.parameters.properties.model.enum, [DEFAULT_MODEL, OTHER]);
  assert.ok(!offered.function.parameters.required.includes('model'), 'model stays optional');

  // And the delegated completion really did go out for the model the task
  // asked for, resolved from a substring against what boot() learned Kronk
  // was serving — not the session's own model.
  const models = stub.chat.filter((b) => b.stream).map((b) => b.model);
  assert.ok(models.includes(OTHER), `expected a request for ${OTHER}, saw ${JSON.stringify(models)}`);
  assert.ok(models.includes(DEFAULT_MODEL), 'the main turn itself still ran on the session model');
});
