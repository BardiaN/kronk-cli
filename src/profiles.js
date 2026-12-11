import { config } from './config.js';
import { listModelDetails, modelDetail } from './client.js';
import { recordSpeed, speedFor } from './speed.js';

/**
 * Model profiles: what each served model is, in words the orchestrating model
 * can choose by.
 *
 * The bare id of a model says almost nothing about how it behaves. A
 * mixture-of-experts "35B-A3B" decodes like a 3B model; a dense "27B" like a
 * 27B one; "1.5B coder" looks like the ideal cheap helper and is too weak to
 * drive tools. A profile is derived from what Kronk already reports about the
 * file (`GET /v1/kronk/models/<id>`, nothing else is ever contacted), plus the
 * speed measured from real turns (src/speed.js), merged under whatever the user
 * wrote in `models` in ~/.kronk-cli.json.
 *
 * Tag vocabulary (small on purpose; each is a thing a delegation choice turns on):
 *   fast          few active parameters per token: quick to decode
 *   deep          many active parameters per token: slower, stronger
 *   long-context  configured window of at least LONG_CONTEXT_MIN tokens
 *   vision        carries a multimodal projector, can read images
 *   code          tagged or named as a coding model
 *   tiny          too small for agent work; left out of the task tool's choices
 *   no-tools      chat template has no tool-calling; left out likewise
 * A user override that lists `tags` replaces the derived set, so dropping
 * `tiny` there is how a small model is opted back in.
 */

/** Active parameters (billions) at or below this: `fast`. */
export const FAST_ACTIVE_MAX = 8;
/** Active parameters (billions) at or above this: `deep`. */
export const DEEP_ACTIVE_MIN = 20;
/** Total parameters (billions) below this: `tiny`. */
export const TINY_TOTAL_MAX = 4;
/** Context window (tokens) at or above this: `long-context`. */
export const LONG_CONTEXT_MIN = 100_000;
/** Tags that take a model out of the task tool's list. */
export const NOT_FOR_AGENTS = ['tiny', 'no-tools'];

const UNIT = { M: 1e-3, B: 1, T: 1e3 };

/** Rough bits per weight by quantisation family, for sizing a file whose label does not say. */
function bitsPerWeight(quant) {
  const q = String(quant ?? '').toUpperCase();
  if (/^F32/.test(q)) return 32;
  if (/^(BF|F)16/.test(q)) return 16;
  const m = /^I?Q(\d)/.exec(q);
  if (!m) return null;
  const bits = Number(m[1]);
  return bits === 8 ? 8.5 : bits + 0.85;
}

/**
 * Read GGUF's `general.size_label`: "27B", "35B-A3B", "1.5B", "135M" give a
 * total and, when it says so, the active count. "128x1.8B" style labels give
 * neither reliably (experts x per-expert size), so they return nulls and the
 * caller falls back on the file size.
 */
export function parseSizeLabel(label) {
  const s = String(label ?? '').trim();
  const m = /^(\d+(?:\.\d+)?)([MBT])(?:-A(\d+(?:\.\d+)?)([MBT]))?$/i.exec(s);
  if (!m) return { total: null, active: null };
  const total = Number(m[1]) * UNIT[m[2].toUpperCase()];
  const active = m[3] ? Number(m[3]) * UNIT[m[4].toUpperCase()] : null;
  return { total, active };
}

/**
 * The size a model's name or id spells out: "Qwen4-35B-A3B" gives 35 and 3,
 * "qwen2.5-coder-1.5b-q8_0" gives 1.5. Only a size standing as its own word
 * counts, so the "2.5" in "qwen2.5" and the "E4B" in a Gemma id do not. Used
 * when `general.size_label` is a shape parseSizeLabel cannot read, such as
 * Qwen4's "256x23B" (experts x something), before falling back on file size,
 * which a dynamic quant that keeps half its bytes at high precision throws off
 * by a factor of two.
 */
export function sizeFromName(name) {
  const m = /(?:^|[-_\s/])(\d+(?:\.\d+)?)([MBT])(?:-A(\d+(?:\.\d+)?)([MBT]))?(?=$|[-_\s/.])/i.exec(String(name ?? ''));
  if (!m) return { total: null, active: null };
  return parseSizeLabel(`${m[1]}${m[2]}${m[3] ? `-A${m[3]}${m[4]}` : ''}`);
}

const num = (v) => {
  const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v);
  return Number.isFinite(n) ? n : null;
};

/** The share of a MoE file's weights read per token, or null when it is dense or unknown. */
function activeFraction(detail, meta, arch) {
  const w = detail.vram?.weights;
  const moe = detail.vram?.moe;
  const count = num(moe?.expert_count) ?? num(meta[`${arch}.expert_count`]);
  const used = num(moe?.expert_used_count) ?? num(meta[`${arch}.expert_used_count`]);
  if (!count || count < 2 || !used) return null;
  if (w?.total_bytes && w.always_active_bytes != null && w.expert_bytes_total != null) {
    return (w.always_active_bytes + (w.expert_bytes_total * used) / count) / w.total_bytes;
  }
  return used / count;
}

const hasTemplate = (t) => typeof t === 'string' && t.length > 0;

/**
 * One model's profile from the payload of `GET /v1/kronk/models/<id>`. Pure.
 * Anything Kronk did not say stays null rather than being guessed, and the
 * tags that depend on it are simply not given.
 *
 * @returns {{id:string,size:number|null,quantization:string|null,moe:boolean,
 *   totalB:number|null,activeB:number|null,approx:boolean,totalApprox:boolean,contextWindow:number|null,
 *   vision:boolean,toolCalling:boolean|null,reasoning:boolean|null,tags:string[],
 *   note:string|null,agentOk:boolean}}
 */
export function deriveProfile(detail) {
  const meta = detail?.metadata ?? {};
  const arch = meta['general.architecture'] ?? '';
  const frac = activeFraction(detail ?? {}, meta, arch);
  const moe = frac != null;
  const size = num(detail?.size);
  const quantization = detail?.quantization ?? null;

  let { total, active } = parseSizeLabel(meta['general.size_label']);
  if (total == null) ({ total, active } = sizeFromName(meta['general.name']));
  if (total == null) ({ total, active } = sizeFromName(detail?.id));
  let approx = false;
  let totalApprox = false;
  if (total == null) {
    const bpw = bitsPerWeight(quantization);
    if (size && bpw) { total = (size * 8) / bpw / 1e9; approx = true; totalApprox = true; }
  }
  if (active == null && total != null) {
    active = moe ? total * frac : total;
    if (moe) approx = true;
  }
  const round = (n) => (n == null ? null : Math.round(n * 10) / 10);

  const ctxNative = num(meta[`${arch}.context_length`]);
  const contextWindow = num(detail?.model_config?.['context-window']) ?? ctxNative;
  // Kronk 1.33 serves `template: ""` and keeps the real one in the metadata.
  const template = [detail?.template, meta['tokenizer.chat_template']].find(hasTemplate);
  const toolCalling = hasTemplate(template) ? /tool/i.test(template) : null;
  const reasoning = hasTemplate(template) ? /think/i.test(template) : null;
  const vision = Boolean(detail?.has_projection);
  const label = `${meta['general.tags'] ?? ''} ${meta['general.name'] ?? ''} ${detail?.id ?? ''}`;

  const tags = [];
  if (active != null && active <= FAST_ACTIVE_MAX) tags.push('fast');
  if (active != null && active >= DEEP_ACTIVE_MIN) tags.push('deep');
  if (contextWindow != null && contextWindow >= LONG_CONTEXT_MIN) tags.push('long-context');
  if (vision) tags.push('vision');
  if (/\bcode(?:r|qwen)?\b|coder/i.test(label)) tags.push('code');
  if (total != null && total < TINY_TOTAL_MAX) tags.push('tiny');
  if (toolCalling === false) tags.push('no-tools');

  const p = {
    id: detail?.id ?? '', size, quantization, moe, totalB: round(total), activeB: round(active), approx, totalApprox,
    contextWindow, vision, toolCalling, reasoning, tags, note: null,
  };
  return { ...p, agentOk: agentOk(p) };
}

export const agentOk = (p) => !p.tags.some((t) => NOT_FOR_AGENTS.includes(t));

/** The override for an id: exact, else the same model without its /AGENT suffix. */
export function overrideFor(id, overrides = config.models) {
  if (!overrides) return null;
  return overrides[id] ?? overrides[String(id).replace(/\/AGENT$/, '')] ?? null;
}

/** A derived profile with the user's `tags` and `note` laid over it. */
export function mergeOverride(profile, override) {
  if (!override) return profile;
  const merged = { ...profile, tags: override.tags ?? profile.tags, note: override.note ?? profile.note };
  return { ...merged, agentOk: agentOk(merged) };
}

/** Longest note, and most tags, shown in a one-line profile inside a prompt. */
export const MAX_NOTE_CHARS = 80;
export const MAX_TAGS_SHOWN = 6;

const fmtB = (n) => (n >= 1 ? `${Number.isInteger(n) ? n : n.toFixed(1)}B` : `${Math.round(n * 1000)}M`);
const fmtCtx = (n) => (n >= 1000 ? `${Math.floor(n / 1000)}k` : String(n));

/**
 * The one line a model reads: "MoE 35B, ~3B active, fast, ~76 tok/s, 131k ctx: note".
 * `speed` is what src/speed.js measured, if anything; `ttft` adds time to first token.
 */
export function profileText(p, speed = null, { ttft = false, compact = false } = {}) {
  const bits = [];
  if (p.totalB != null) {
    const tilde = p.totalApprox ? '~' : '';
    bits.push(`${p.moe ? 'MoE' : 'dense'} ${tilde}${fmtB(p.totalB)}`);
    if (p.moe && p.activeB != null) bits.push(`~${fmtB(p.activeB)} active`);
  } else if (p.moe) bits.push('MoE');
  for (const t of (compact ? p.tags.slice(0, MAX_TAGS_SHOWN) : p.tags)) {
    if (t === 'long-context') continue;
    bits.push(t === 'tiny' ? 'tiny, not for agent work' : t === 'no-tools' ? 'no tool calling, not for agent work' : t);
  }
  if (speed) bits.push(`~${Math.round(speed.tps)} tok/s${ttft && speed.ttft ? `, ttft ~${Math.round(speed.ttft)}ms` : ''}`);
  if (p.contextWindow) bits.push(`${fmtCtx(p.contextWindow)} ctx`);
  const note = compact && p.note?.length > MAX_NOTE_CHARS ? `${p.note.slice(0, MAX_NOTE_CHARS - 1)}…` : p.note;
  return `${bits.join(', ')}${note ? `: ${note}` : ''}`;
}

// ---- the session's registry -------------------------------------------------

/** id -> derived profile, filled by refreshProfiles. Overrides are applied on read. */
const derived = new Map();

/** id|size pairs Kronk would not describe (404, timeout): not asked again this session. */
const failed = new Set();

/** Test-only. */
export function resetProfiles() { derived.clear(); failed.clear(); }

/** How long startup and `/model` wait for profiling before carrying on without it. */
export const PROFILE_BUDGET_MS = 3000;

/** Wait for `promise`, but never longer than `ms`; its rejection is swallowed. */
export async function withinBudget(promise, ms = PROFILE_BUDGET_MS) {
  let timer;
  try {
    await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
  } catch { /* no profile is not an error */ } finally { clearTimeout(timer); }
}

/** The profile to show for an id, overrides applied, or null if never seen. */
export function profileFor(id) {
  const p = derived.get(id);
  return p ? mergeOverride(p, overrideFor(id)) : null;
}

/** Profile plus measured speed, as one line; null when the model is unknown. */
export function describeModel(id, opts) {
  const p = profileFor(id);
  return p ? profileText(p, p.size ? speedFor(id, p.size) : null, opts) : null;
}

/** Whether a delegated task may be offered this model. Unknown models are offered. */
export const offerable = (id) => profileFor(id)?.agentOk ?? true;

/** Fold one response's stats into the speed store for this model. */
export function noteUsage(id, usage) {
  const p = derived.get(id);
  return p?.size ? recordSpeed(id, p.size, usage) : null;
}

/** Override ids that match none of the served ids (a typo, or a model since removed). */
export function unmatchedOverrides(ids, overrides = config.models) {
  return Object.keys(overrides ?? {}).filter((k) => !ids.some((id) => id === k || id.replace(/\/AGENT$/, '') === k));
}

/**
 * Profile every served chat model Kronk has not been asked about yet, or whose
 * file size changed. A model that appears later is profiled the next time this
 * runs with the refreshed list; nothing is configured by hand. Failures leave
 * a model without a profile, which means "no opinion", never an error.
 */
export async function refreshProfiles(ids, { details = listModelDetails, fetchDetail = modelDetail } = {}) {
  const chat = ids.filter((id) => !/embedding|rerank/i.test(id));
  const sizes = new Map((await details().catch(() => [])).map((d) => [d.id, d.size]));
  for (const id of [...derived.keys()]) if (!chat.includes(id)) derived.delete(id);
  const key = (id) => `${id}|${sizes.get(id) ?? ''}`;
  const todo = chat.filter((id) => !failed.has(key(id))
    && (!derived.has(id) || (sizes.has(id) && derived.get(id).size !== sizes.get(id))));
  await Promise.all(todo.map(async (id) => {
    const d = await fetchDetail(id);
    if (d) derived.set(id, deriveProfile({ ...d, id: d.id ?? id }));
    else failed.add(key(id));
  }));
}
