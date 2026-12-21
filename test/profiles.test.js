import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync, mkdtempSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { config, cleanOverrides } from '../src/config.js';
import {
  deriveProfile, parseSizeLabel, sizeFromName, mergeOverride, profileText, refreshProfiles, resetProfiles,
  profileFor, describeModel, noteUsage, unmatchedOverrides, withinBudget, FAST_ACTIVE_MAX, DEEP_ACTIVE_MIN,
} from '../src/profiles.js';
import { modelDetail } from '../src/client.js';
import { recordSpeed, speedFor, MIN_TOKENS } from '../src/speed.js';
import { setServedModels, TASK_TOOL } from '../src/subagent.js';
import { statusReport } from '../src/status.js';


// Trimmed from GET /v1/kronk/models/<id> on a real Kronk; see _trimmed in each file.
const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/models/${n}.json`, import.meta.url), 'utf8'));
const moe = fx('qwen36-moe');
const dense = fx('qwen38-dense');
const coder = fx('coder-1.5b');
const vision = fx('inkling-vision');
const qwen4 = fx('qwen4-moe');

beforeEach(() => { config.speedDir = mkdtempSync(join(tmpdir(), 'kronk-speed-')); resetProfiles(); config.models = {}; setServedModels(null); });

test('size labels: total, active, and the ones that say neither', () => {
  assert.deepEqual(parseSizeLabel('35B-A3B'), { total: 35, active: 3 });
  assert.deepEqual(parseSizeLabel('27B'), { total: 27, active: null });
  assert.deepEqual(parseSizeLabel('135M'), { total: 0.135, active: null });
  assert.deepEqual(parseSizeLabel('128x1.8B'), { total: null, active: null });
  assert.deepEqual(parseSizeLabel(undefined), { total: null, active: null });
});

test('Qwen3.6 35B-A3B is a MoE with 3B active: fast, long enough, sees images', () => {
  const p = deriveProfile(moe);
  assert.equal(p.moe, true);
  assert.equal(p.totalB, 35);
  assert.equal(p.activeB, 3);
  assert.equal(p.quantization, 'Q4_K_M');
  assert.equal(p.contextWindow, 32768);
  assert.equal(p.toolCalling, true);
  assert.equal(p.reasoning, true);
  assert.deepEqual(p.tags, ['fast', 'vision']);
  assert.equal(p.agentOk, true);
});

test('Qwen3.8 27B is dense with every parameter active: deep, not fast', () => {
  const p = deriveProfile(dense);
  assert.equal(p.moe, false);
  assert.equal(p.activeB, 27);
  assert.ok(p.activeB >= DEEP_ACTIVE_MIN);
  assert.deepEqual(p.tags, ['deep', 'long-context', 'vision']);
  assert.equal(p.contextWindow, 131072);
});

test('a 1.5B coder is tiny, tagged code, and not for agent work', () => {
  const p = deriveProfile(coder);
  assert.equal(p.totalB, 1.5);
  assert.ok(p.activeB <= FAST_ACTIVE_MAX);
  assert.deepEqual(p.tags, ['fast', 'code', 'tiny']);
  assert.equal(p.reasoning, false);
  assert.equal(p.agentOk, false);
  assert.match(profileText(p), /tiny, not for agent work/);
});

test('a vision MoE whose size label is "128x1.8B" is sized from the file instead', () => {
  const p = deriveProfile(vision);
  assert.equal(p.moe, true);
  assert.equal(p.approx, true);
  assert.match(profileText(p), /^MoE ~2\d(\.\d)?B, ~\d(\.\d)?B active/);
  assert.ok(p.totalB > 20 && p.totalB < 35, `total ${p.totalB}`);
  assert.ok(p.activeB > 2 && p.activeB < 5, `active ${p.activeB}`);
  assert.ok(p.tags.includes('vision') && p.tags.includes('fast') && p.tags.includes('long-context'));
});

test('a size in a name counts only as its own word', () => {
  assert.deepEqual(sizeFromName('Qwen4-35B-A3B'), { total: 35, active: 3 });
  assert.deepEqual(sizeFromName('ggml-org/qwen2.5-coder-1.5b-q8_0'), { total: 1.5, active: null });
  assert.deepEqual(sizeFromName('Qwen2.5 Coder 1.5B'), { total: 1.5, active: null });
  assert.deepEqual(sizeFromName('unsloth/Swift-Qwen3.8-27B-Q8_0'), { total: 27, active: null });
  assert.deepEqual(sizeFromName('google/gemma-4-E4B-it'), { total: null, active: null });
  assert.deepEqual(sizeFromName('Inkling 2 Mini'), { total: null, active: null });
  assert.deepEqual(sizeFromName(undefined), { total: null, active: null });
});

test('Qwen4 35B-A3B, labelled "256x23B" in a dynamic Q2 quant, is sized from its name: 3B active, fast', () => {
  const p = deriveProfile(qwen4);
  assert.equal(p.moe, true);
  assert.equal(p.totalB, 35);
  assert.equal(p.activeB, 3);
  assert.equal(p.totalApprox, false);
  assert.deepEqual(p.tags, ['fast', 'long-context', 'vision']);
  assert.match(profileText(p), /^MoE 35B, ~3B active, fast/);
});

test('an empty top-level template falls back to the one in the metadata', () => {
  assert.equal(qwen4.template, '');
  const p = deriveProfile(qwen4);
  assert.equal(p.toolCalling, true);
  assert.equal(p.reasoning, true);
});

test('a missing template leaves tool calling unknown, and unknown is not "no tools"', () => {
  const p = deriveProfile({ ...dense, template: undefined });
  assert.equal(p.toolCalling, null);
  assert.equal(p.agentOk, true);
  assert.equal(deriveProfile({ ...dense, template: 'plain chat' }).agentOk, false);
});

test('an empty payload is a profile with no opinions, not a throw', () => {
  const p = deriveProfile({});
  assert.deepEqual(p.tags, []);
  assert.equal(p.totalB, null);
  assert.equal(profileText(p), '');
});

test('override: user tags replace the derived set and note is appended; dropping tiny opts a model in', () => {
  const base = deriveProfile(moe);
  const m = mergeOverride(base, { tags: ['deep', 'code'], note: 'use for changes' });
  assert.deepEqual(m.tags, ['deep', 'code']);
  assert.match(profileText(m), /^MoE 35B, ~3B active, deep, code, 32k ctx: use for changes$/);
  assert.equal(mergeOverride(base, null), base);
  const opted = mergeOverride(deriveProfile(coder), { tags: ['fast', 'code'] });
  assert.equal(opted.agentOk, true);
});

test('hand-written overrides are cleaned: bad shapes dropped, tags deduplicated', () => {
  assert.deepEqual(cleanOverrides({ a: { tags: ['x', 'x', 3, ' y '], note: ' hi ' }, b: 'no', c: [] }),
    { a: { tags: ['x', 'y'], note: 'hi' } });
  assert.deepEqual(cleanOverrides('nope'), {});
});

test('profileFor applies the override for the exact id or the id without /AGENT', async () => {
  await refreshProfiles(['m/AGENT'], { details: async () => [], fetchDetail: async () => ({ ...dense, id: 'm/AGENT' }) });
  config.models = { m: { note: 'by base id' } };
  assert.equal(profileFor('m/AGENT').note, 'by base id');
  config.models = { 'm/AGENT': { note: 'exact' }, m: { note: 'base' } };
  assert.equal(profileFor('m/AGENT').note, 'exact');
  assert.deepEqual(unmatchedOverrides(['m/AGENT'], { m: {}, typo: {} }), ['typo']);
});

test('refreshProfiles profiles a new model on first sight and re-reads one whose size changed', async () => {
  const asked = [];
  const fetchDetail = async (id) => { asked.push(id); return id === 'a' ? { ...moe, id } : { ...dense, id }; };
  const details = async () => [{ id: 'a', size: moe.size }, { id: 'b', size: dense.size }];
  await refreshProfiles(['a'], { details, fetchDetail });
  assert.deepEqual(asked, ['a']);
  await refreshProfiles(['a', 'b', 'text-embedding-x'], { details, fetchDetail });
  assert.deepEqual(asked, ['a', 'b'], 'a is cached, the embedding model is never asked about');
  await refreshProfiles(['a', 'b'], { details: async () => [{ id: 'a', size: 1 }], fetchDetail });
  assert.deepEqual(asked, ['a', 'b', 'a'], 'a new size on disk is a new model');
});

test('a server that will not describe a model leaves it without a profile', async () => {
  await refreshProfiles(['x'], { details: async () => { throw new Error('down'); }, fetchDetail: async () => null });
  assert.equal(profileFor('x'), null);
  assert.equal(describeModel('x'), null);
});

test('speed store: round trip, smoothing, short replies ignored, reset when the file size changes', () => {
  const usage = (tps, n = 100, ttft = 500) => ({ tokens_per_second: tps, completion_tokens: n, time_to_first_token_ms: ttft });
  assert.equal(speedFor('s', 10), null);
  assert.equal(recordSpeed('s', 10, usage(80, MIN_TOKENS - 1)), null, 'too short to mean anything');
  assert.equal(recordSpeed('s', null, usage(80)), null, 'unknown size is not recorded');
  recordSpeed('s', 10, usage(80));
  assert.deepEqual(speedFor('s', 10), { tps: 80, ttft: 500, n: 1 });
  recordSpeed('s', 10, usage(40, 100, 1000));
  const s = speedFor('s', 10);
  assert.ok(s.tps > 40 && s.tps < 80 && s.n === 2);
  assert.equal(speedFor('s', 11), null, 'a different size reads as nothing');
  recordSpeed('s', 11, usage(20));
  assert.deepEqual(speedFor('s', 11), { tps: 20, ttft: 500, n: 1 }, 're-quantised: started over');
  assert.equal(speedFor('s', 10), null);
  // Windows has no POSIX mode bits to check.
  if (process.platform !== 'win32') assert.equal(statSync(join(config.speedDir, 'speed.json')).mode & 0o077, 0, 'private file');
});

test('measured speed shows in the profile once a turn has been recorded', async () => {
  await refreshProfiles(['a'], { details: async () => [], fetchDetail: async () => ({ ...moe, id: 'a' }) });
  assert.doesNotMatch(describeModel('a'), /tok\/s/);
  noteUsage('a', { tokens_per_second: 76.4, completion_tokens: 200, time_to_first_token_ms: 640 });
  assert.match(describeModel('a'), /~76 tok\/s/);
  assert.match(describeModel('a', { ttft: true }), /~76 tok\/s, ttft ~640ms/);
  assert.equal(noteUsage('unseen', { tokens_per_second: 50, completion_tokens: 200 }), null);
});

test('the task tool lists each model with its profile and leaves out tiny ones', async () => {
  const by = { a: moe, b: dense, c: coder };
  await refreshProfiles(Object.keys(by), { details: async () => [], fetchDetail: async (id) => ({ ...by[id], id }) });
  setServedModels(['a', 'b', 'c']);
  const m = TASK_TOOL.function.parameters.properties.model;
  assert.deepEqual(m.enum, ['a', 'b']);
  assert.match(m.description, /^- a — MoE 35B, ~3B active, fast, vision, 32k ctx$/m);
  assert.match(m.description, /^- b — dense 27B, deep, vision, 131k ctx$/m);
  assert.doesNotMatch(m.description, /^- c/m);

  config.models = { c: { tags: ['code', 'fast'], note: 'quick edits' } };
  setServedModels(['a', 'b', 'c']);
  const again = TASK_TOOL.function.parameters.properties.model;
  assert.deepEqual(again.enum, ['a', 'b', 'c']);
  assert.match(again.description, /^- c — dense 1\.5B, code, fast, 32k ctx: quick edits$/m);
});

test('a model with no profile is still offered, by bare id', () => {
  setServedModels(['plain']);
  const m = TASK_TOOL.function.parameters.properties.model;
  assert.deepEqual(m.enum, ['plain']);
  assert.match(m.description, /^- plain$/m);
});

test('/status lists profiles and an override that matches nothing', () => {
  const t = statusReport({
    profiles: [{ id: 'a', line: 'MoE 35B, fast' }, { id: 'b', line: null }],
    unmatchedOverrides: ['typo'],
  }).join('\n');
  assert.match(t, /^models\n {2}a — MoE 35B, fast\n {2}b$/m);
  assert.match(t, /"models" in .* has an entry for "typo"/);
});

test('a corrupt speed file is left alone and that sample skipped', () => {
  writeFileSync(join(config.speedDir, 'speed.json'), '{ not json');
  assert.equal(recordSpeed('s', 10, { tokens_per_second: 50, completion_tokens: 100 }), null);
  assert.equal(readFileSync(join(config.speedDir, 'speed.json'), 'utf8'), '{ not json');
  assert.equal(speedFor('s', 10), null);
});

test('a speed write leaves no temp file behind', () => {
  recordSpeed('s', 10, { tokens_per_second: 50, completion_tokens: 100 });
  assert.deepEqual(readdirSync(config.speedDir), ['speed.json']);
});

test('modelDetail gives up on a stalled server; withinBudget bounds a profile refresh that never ends', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (_u, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  try {
    assert.equal(await modelDetail('x', 20), null);
  } finally { globalThis.fetch = real; }
  const t0 = Date.now();
  await withinBudget(new Promise(() => {}), 30);
  assert.ok(Date.now() - t0 < 1000);
});

test('a model Kronk would not describe is not asked about again until its size changes', async () => {
  let asks = 0;
  const fetchDetail = async () => { asks++; return null; };
  const details = async () => [{ id: 'z', size: 5 }];
  await refreshProfiles(['z'], { details, fetchDetail });
  await refreshProfiles(['z'], { details, fetchDetail });
  assert.equal(asks, 1);
  await refreshProfiles(['z'], { details: async () => [{ id: 'z', size: 6 }], fetchDetail });
  assert.equal(asks, 2);
});

test('the task tool text caps notes, tags and the number of models described', async () => {
  const ids = Array.from({ length: 14 }, (_, i) => `m${i}`);
  await refreshProfiles(ids, { details: async () => [], fetchDetail: async (id) => ({ ...dense, id }) });
  config.models = { m0: { tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], note: 'x'.repeat(200) } };
  setServedModels(ids);
  const m = TASK_TOOL.function.parameters.properties.model;
  assert.equal(m.enum.length, 14, 'the enum is never cut');
  const line0 = m.description.split('\n').find((l) => l.startsWith('- m0'));
  assert.ok(!/ g,| h,/.test(line0) && line0.endsWith('…') && line0.length < 200);
  assert.match(m.description, /… 2 more/);
  assert.doesNotMatch(m.description, /^- m13/m);
});
