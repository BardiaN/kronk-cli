import { config, headers } from './config.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { createSseParser, accumulateToolCalls, errorUsage, errorFrame } from './sse.js';

async function req(path, init = {}) {
  const res = await fetch(`${config.baseUrl}${path}`, { headers: headers(), ...init });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`${res.status} ${path} — ${body.slice(0, 400)}`);
    err.status = res.status;
    err.body = body.slice(0, 4000);
    // Kept off the message so overflow detection and display are unchanged.
    try { err.usage = errorUsage(JSON.parse(body)); } catch { err.usage = null; }
    throw err;
  }
  return res;
}

export async function listModels() {
  const { data } = await (await req('/models')).json();
  return data.map((m) => m.id);
}

// Which model-metadata key names each sampling parameter, and how the same
// value is spelled in `model_config['sampling-parameters']` once the profile
// has been applied.
const SAMPLING_KEYS = [
  { meta: 'general.sampling.temp', effective: 'temperature', label: 'temperature' },
  { meta: 'general.sampling.top_k', effective: 'top_k', label: 'top_k' },
  { meta: 'general.sampling.top_p', effective: 'top_p', label: 'top_p' },
];

// Metadata travels GGUF -> YAML -> JSON before it reaches here, and that chain
// can land a value a few float64 ULPs from where it started — observed on this
// exact pair: Number('0.95') and 0.9500001 differ by ~1.0e-7. The 1e-9 anchor
// suggested for this feature is tighter than that observed noise and would
// misfire on the very case it exists to swallow, so the tolerance here is
// 1e-6: an order of magnitude above the measured round-trip noise, and still
// four-plus orders of magnitude below the smallest override a person would
// plausibly type (e.g. 0.6 vs 1).
const SAMPLING_TOLERANCE = 1e-6;

// `Number(null)` and `Number('')` are both 0, so coercing first and testing
// Number.isFinite afterwards reads an absent value as a deliberate zero and
// warns about a parameter nobody set. Kronk does emit both shapes in
// `model_config` — `reasoning_effort` and `grammar` come back as empty strings
// on this server today — so reject them before coercing, not after.
function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Compare a model's own sampling metadata (GGUF values, always strings) against
 * the effective sampling-parameters Kronk is actually applying (profile-merged,
 * always numbers). Pure — no I/O — so this is the whole testable surface for
 * the startup warning: the boot path just hands it what `/kronk/models/{id}`
 * already returned.
 *
 * A side that is missing, or does not parse to a finite number, is "no
 * opinion" rather than a difference — a model with no sampling metadata, or a
 * profile field this build doesn't recognise, must never produce a warning.
 *
 * Returns null when there is nothing to report, or the list of parameters
 * that disagree — each with the model's own value and the effective one —
 * for the caller to render as a single line.
 */
export function samplingOverride(metadata, sampling) {
  if (!metadata || !sampling) return null;
  const diffs = [];
  for (const { meta, effective, label } of SAMPLING_KEYS) {
    const modelValue = num(metadata[meta]);
    const effectiveValue = num(sampling[effective]);
    if (modelValue === null || effectiveValue === null) continue;
    if (Math.abs(modelValue - effectiveValue) > SAMPLING_TOLERANCE) {
      diffs.push({ param: label, model: modelValue, effective: effectiveValue });
    }
  }
  return diffs.length ? diffs : null;
}

export const NO_LIMITS = {
  configured: null, native: null, preserveThinking: false, samplingDiff: null, maxTokens: null,
};

/**
 * Everything about one model that the rest of the program is allowed to
 * assume, read out of that model's own profile — pure, so the whole surface
 * is testable without a server.
 *
 * `maxTokens` is the profile's own output cap. Kronk reports 0 for a model
 * whose profile does not set one, which is "no opinion" and not a limit of
 * zero, so it comes back null and the caller keeps its default. Anything else
 * is what the person who wrote the profile decided this model may generate,
 * and it is not ours to halve.
 */
export function parseLimits(d) {
  if (!d) return NO_LIMITS;
  const sampling = d.model_config?.['sampling-parameters'];
  const profileMax = num(sampling?.max_tokens);
  const nativeKey = Object.keys(d.metadata ?? {}).find((k) => k.endsWith('.context_length'));
  const template = d.metadata?.['tokenizer.chat_template'];
  return {
    configured: d.model_config?.['context-window'] ?? null,
    native: nativeKey ? Number(d.metadata[nativeKey]) : null,
    preserveThinking: typeof template === 'string' && template.includes('preserve_thinking'),
    samplingDiff: samplingOverride(d.metadata, sampling),
    maxTokens: profileMax && profileMax > 0 ? profileMax : null,
  };
}

/**
 * Effective context window for a model id, the model's native maximum, the
 * output cap its profile sets, whether its chat template understands
 * `preserve_thinking`, and whether the profile is overriding the model's own
 * sampling values.
 * The id contains slashes, so it must be percent-encoded — Kronk's route takes
 * one path segment and 404s on a raw id.
 *
 * The template is the only reliable source for `preserveThinking`: Kronk
 * reports `model_config["chat-template-kwargs"]` as null even when the
 * profile sets the flag, so what the server is already doing cannot be read
 * back. The sampling comparison has no such gap — metadata and the effective
 * values are both in this same response — so it needs no second request.
 *
 * Every failure answers "unknown" / "no warning", which the caller reads as
 * "say nothing and proceed".
 */
export async function modelLimits(id) {
  try {
    return parseLimits(await (await req(`/kronk/models/${encodeURIComponent(id)}`)).json());
  } catch {
    return NO_LIMITS;
  }
}

/** A model description that takes longer than this is treated as unavailable. */
export const DETAIL_TIMEOUT_MS = 2000;

/**
 * The whole `GET /kronk/models/<id>` payload (metadata, config, weights), or
 * null when Kronk will not say. src/profiles.js derives a model's profile from it.
 */
export async function modelDetail(id, timeoutMs = DETAIL_TIMEOUT_MS) {
  // An ordinary timer, not AbortSignal.timeout: that one is unref'd, so a
  // request stalled with nothing else running would let the process exit.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await req(`/kronk/models/${encodeURIComponent(id)}`, { signal: ctl.signal });
    return await res.json();
  } catch { return null; } finally { clearTimeout(timer); }
}

/** Native Kronk model list: size, projector, validation. */
export async function listModelDetails() {
  try {
    const { data } = await (await req('/kronk/models')).json();
    return data ?? [];
  } catch { return []; }
}

const vision = new Map();

/**
 * Whether Kronk says this model carries a multimodal projector: true, false,
 * or null when the server does not list it (unknown is not "no" — the caller
 * then behaves as before). Only a definite answer is cached.
 */
export async function modelSeesImages(id) {
  const key = `${config.baseUrl}|${id}`;
  if (vision.has(key)) return vision.get(key);
  const d = (await listModelDetails()).find((m) => m.id === id);
  if (!d) return null;
  vision.set(key, Boolean(d.has_projection));
  return vision.get(key);
}

/** Which models are resident in the pool right now, and what they cost. */
export async function listLoaded() {
  try {
    return await (await req('/kronk/models/ps')).json();
  } catch { return []; }
}

export async function tokenize(model, input) {
  try {
    const r = await (await req('/tokenize', {
      method: 'POST',
      body: JSON.stringify({ model, input }),
    })).json();
    return r.tokens;
  } catch {
    return Math.ceil(input.length / 4);
  }
}

/**
 * Stream a chat completion. Yields:
 *   {type:'text',      value}
 *   {type:'reasoning', value}
 *   {type:'usage',     value}   (also ahead of a thrown error that carries usage)
 *   {type:'done',      calls, finish}
 */
/**
 * Waits between attempts when Kronk answers 503 "server busy": its pool had no
 * idle entry to evict, usually because another client's request holds the
 * memory a load needs. That clears in seconds, so the turn waits instead of
 * ending. About 15 s in all, then the error is shown as before.
 */
export const BUSY_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];

/**
 * Whether a request error is Kronk's temporary "server busy". Only a 503
 * marked unavailable or busy counts: anything else (a bad request, a model that
 * does not fit at all, a crash) fails as it always did.
 */
export function isServerBusy(err) {
  if (err?.status !== 503) return false;
  return /server busy|"code"\s*:\s*"unavailable"/i.test(err.body ?? err.message ?? '');
}

export async function* streamChat({
  model, messages, tools, signal, maxTokens, noThink, preserveThinking, toolChoice,
  busyDelays = BUSY_RETRY_DELAYS_MS,
}) {
  let res;
  // Retried only here, before anything has streamed: nothing has been shown
  // or accounted for yet, so sending the same request again is invisible.
  for (let attempt = 0; ; attempt++) {
    try {
      res = await req('/chat/completions', {
        method: 'POST',
        signal,
        body: JSON.stringify({
          model,
          messages,
          ...(tools?.length ? { tools, tool_choice: toolChoice ?? 'auto' } : {}),
          stream: true,
          stream_options: { include_usage: true },
          max_completion_tokens: maxTokens,
          ...(noThink ? { enable_thinking: false } : {}),
          ...(preserveThinking ? { chat_template_kwargs: { preserve_thinking: true } } : {}),
        }),
      });
      break;
    } catch (e) {
      if (isServerBusy(e) && attempt < busyDelays.length && !signal?.aborted) {
        // An interrupt during the wait rejects here, as it would have in fetch.
        await sleep(busyDelays[attempt], undefined, { signal });
        continue;
      }
      // Usage first, error second: the caller accounts for the tokens, then
      // handles the failure as it always did.
      if (e.usage) yield { type: 'usage', value: e.usage };
      throw e;
    }
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const parser = createSseParser();
  const calls = new Map();
  let finish = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    for (const payload of parser.push(dec.decode(value, { stream: true }))) {
      if (payload === '[DONE]') continue;

      let chunk;
      try { chunk = JSON.parse(payload); } catch { continue; }

      if (chunk.usage) yield { type: 'usage', value: chunk.usage };

      // After the usage yield above, so a failure frame's usage is reported
      // before the throw.
      const failure = errorFrame(chunk);
      if (failure) throw failure;

      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finish = choice.finish_reason;

      const d = choice.delta;
      if (!d) continue;

      if (d.reasoning_content) yield { type: 'reasoning', value: d.reasoning_content };
      if (d.content)           yield { type: 'text',      value: d.content };

      accumulateToolCalls(calls, d.tool_calls);
    }
  }

  yield { type: 'done', calls: [...calls.values()], finish };
}

/**
 * Load a model into the pool.
 *
 * Kronk has no explicit "load" endpoint — admission happens on the first
 * inference request, so the cheapest possible completion *is* the load
 * command. A 23 GB MoE takes ~10–25 s off disk. The reply is discarded;
 * only whether it succeeded matters.
 */
export async function warm(id, signal) {
  const res = await req('/chat/completions', {
    method: 'POST',
    signal,
    body: JSON.stringify({
      model: id,
      messages: [{ role: 'user', content: 'hi' }],
      max_completion_tokens: 1,
      enable_thinking: false,
    }),
  });
  await res.text();
}
