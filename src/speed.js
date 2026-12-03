import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { config } from './config.js';
import { privateDir } from './privateDir.js';

/**
 * Measured speed per model, recorded from turns kronk-cli was running anyway.
 *
 * Kronk reports `tokens_per_second` and `time_to_first_token_ms` on every
 * response (the stats line under each answer shows them). This keeps a running
 * average of those two numbers per model so the profile in src/profiles.js can
 * say "~76 tok/s" about a model, instead of guessing from its parameter count.
 * No request is ever made to measure anything.
 *
 * Keyed by model id *and* file size: a re-quantised or replaced file under the
 * same id is a different model, so a size mismatch discards the old numbers.
 * Kept in a private, owner-checked directory (src/privateDir.js) beside the
 * other stores, as one small JSON file.
 */

/** A reply shorter than this says little about decode speed (it is mostly start-up). */
export const MIN_TOKENS = 32;
/** Weight of the newest sample in the running average. */
export const SMOOTHING = 0.3;

export const ROOT = () => config.speedDir ?? join(tmpdir(), 'kronk-cli-speed');
const FILE = () => join(ROOT(), 'speed.json');

/**
 * The stored figures: {} when there are none yet, null when the file exists but
 * cannot be trusted. Null makes the caller skip writing, so a corrupt file is
 * left alone rather than replaced by one holding a single model.
 */
function load() {
  try {
    privateDir(ROOT(), { create: false });
    const data = JSON.parse(readFileSync(FILE(), 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch (e) { return e.code === 'ENOENT' ? {} : null; }
}

const finite = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;
const tenth = (n) => Math.round(Number(n) * 10) / 10;
const blend = (old, sample) => (finite(old) ? old * (1 - SMOOTHING) + sample * SMOOTHING : sample);

/**
 * Fold one response's usage into the store. Returns the new entry, or null
 * when the sample is not usable (too short, no speed reported, unknown size).
 * Never throws: a full disk must not interrupt a turn.
 */
export function recordSpeed(id, size, usage) {
  if (!id || !finite(size) || !usage) return null;
  const tps = usage.tokens_per_second;
  if (!finite(tps) || (usage.completion_tokens ?? 0) < MIN_TOKENS) return null;
  try {
    const all = load();
    if (!all) return null;
    const prev = all[id]?.size === size ? all[id] : { size, n: 0 };
    const ttft = usage.time_to_first_token_ms;
    // Rebuilt from plain rounded numbers: what Kronk sent is never written
    // as it arrived, only a figure this function computed from it.
    const entry = {
      size,
      tps: tenth(blend(prev.tps, tps)),
      ...(finite(ttft) || finite(prev.ttft) ? { ttft: tenth(blend(prev.ttft, finite(ttft) ? ttft : prev.ttft)) } : {}),
      n: Math.min(Math.trunc(prev.n) + 1, 1e6),
    };
    all[id] = entry;
    privateDir(ROOT());
    // Whole file or nothing: a reader never sees half of one.
    const tmp = `${FILE()}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, FILE());
    } catch (e) { try { unlinkSync(tmp); } catch { /* already gone */ } throw e; }
    return entry;
  } catch { return null; }
}

/** What has been measured for this exact file, or null. */
export function speedFor(id, size) {
  const e = (load() ?? {})[id];
  return e && e.size === size && finite(e.tps) ? { tps: e.tps, ttft: finite(e.ttft) ? e.ttft : null, n: e.n } : null;
}
