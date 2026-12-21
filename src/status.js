// `/status`: one screen that says whether the configuration is doing what the
// user thinks it is. Everything here is gathered at startup or read from state
// already in memory; the report itself touches neither disk nor network.

/** Top-level keys `~/.kronk-cli.json` understands (src/config.js, plus `mcpServers` in src/mcp.js). */
export const KNOWN_KEYS = [
  'autoCompact', 'baseUrl', 'compactAt', 'denyUnapproved', 'distill', 'distillAt', 'distillReadAt', 'hooks',
  'maxSteps', 'maxTokens', 'mcpServers', 'model', 'modelConfigPath', 'models', 'noThink', 'presets',
  'preserveThinking', 'replayReasoning', 'rescueDir', 'sandboxReadable', 'sessionDir',
  'showThinking', 'speedDir', 'subagentModel', 'subagentSteps', 'subagents', 'suggest', 'taskLog',
  'taskLogDir',
  'termBellSeconds', 'termStatus', 'theme', 'token', 'updateCacheFile', 'updateCheck', 'warm',
];

/** Edit distance, for "did you mean". Keys are short, so the plain table is fine. */
function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length];
}

/** The known key a typo is probably meant for, or null. */
export function suggestKey(key, known = KNOWN_KEYS) {
  let best = null;
  let bestD = Infinity;
  for (const k of known) {
    const d = distance(key.toLowerCase(), k.toLowerCase());
    if (d < bestD) { best = k; bestD = d; }
  }
  return bestD <= Math.max(2, Math.floor(key.length / 3)) ? best : null;
}

/** Keys in the config file that nothing reads. */
export const unknownKeys = (keys = [], known = KNOWN_KEYS) => keys.filter((k) => !known.includes(k));

/**
 * @param {object} s
 * @param {string} s.version
 * @param {string} s.baseUrl
 * @param {string} [s.model]
 * @param {{path:string,state:string,keys:string[]}} s.config
 * @param {string|null} [s.contextFile]      agent file loaded from the launch folder, if any
 * @param {{pre:Array,post:Array,interrupt:Array,dropped:number}} [s.hooks]  from parseHooks
 * @param {string[]} [s.toolNames]           every tool name the model can call
 * @param {boolean} [s.mcpRequested]
 * @param {Array<{name:string,tools:number}>} [s.mcpServers]  connected servers
 * @param {Array<{name:string,error:string}>} [s.mcpFailures]
 * @param {Array<{param:string,effective:*,model:*}>|null} [s.samplingOverride]
 * @param {Array<{id:string,line:string|null}>} [s.profiles]  one line per served chat model (src/profiles.js)
 * @param {string[]} [s.unmatchedOverrides]  `models` keys in the config that no served id matches
 * @returns {string[]} plain lines, no colour; the caller decides how to print them
 */
export function statusReport(s = {}) {
  const out = [];
  const problems = [];
  const cfg = s.config ?? { path: '~/.kronk-cli.json', state: 'missing', keys: [] };

  out.push(`kronk-cli ${s.version ?? 'unknown'}`);
  out.push(`server    ${s.baseUrl ?? 'unknown'}`);
  out.push(`model     ${s.model ?? 'none selected'}`);

  const parsed = {
    ok: 'parsed',
    missing: 'not present (defaults in use)',
    invalid: 'NOT parsed: invalid, nothing from it is active',
    unreadable: 'NOT read: nothing from it is active',
  }[cfg.state] ?? cfg.state;
  out.push(`config    ${cfg.path} · ${parsed}`);
  out.push(`context   ${s.contextFile ?? 'no agent file in the launch folder'}`);

  const hooks = s.hooks ?? { pre: [], post: [], interrupt: [], dropped: 0 };
  out.push(`hooks     ${hooks.pre.length} pre · ${hooks.post.length} post · ${(hooks.interrupt ?? []).length} interrupt`);
  if (s.mcpRequested) {
    const ok = s.mcpServers ?? [];
    out.push(`mcp       ${ok.length ? ok.map((m) => `${m.name}(${m.tools})`).join(' · ') : 'none connected'}`);
  } else {
    out.push('mcp       not attached (--mcp)');
  }

  if (cfg.state === 'invalid' || cfg.state === 'unreadable') {
    problems.push(`${cfg.path} was not loaded: hooks, presets and settings in it are not active`);
  }

  for (const k of unknownKeys(cfg.keys)) {
    const near = suggestKey(k);
    problems.push(`unknown key "${k}" in ${cfg.path}, nothing reads it${near ? ` (did you mean "${near}"?)` : ''}`);
  }

  if (hooks.dropped) {
    problems.push(`${hooks.dropped} hook ${hooks.dropped === 1 ? 'entry was' : 'entries were'} dropped as malformed: each needs a non-empty "command" and a valid "match" regular expression`);
  }
  const names = s.toolNames ?? [];
  if (names.length) {
    for (const phase of ['pre', 'post']) {
      for (const h of hooks[phase]) {
        if (!names.some((n) => h.re.test(n))) {
          problems.push(`${phase} hook "${h.re.source}" matches no tool name, so it never runs`);
        }
      }
    }
  }

  for (const f of s.mcpFailures ?? []) problems.push(`mcp ${f.name} failed to connect: ${String(f.error).slice(0, 160)}`);
  for (const m of s.mcpServers ?? []) if (!m.tools) problems.push(`mcp ${m.name} connected but exposes no tools`);

  if (s.samplingOverride?.length) {
    const named = s.samplingOverride.map((d) => `${d.param} ${d.effective} (model recommends ${d.model})`).join(', ');
    problems.push(`the profile overrides the model's own sampling: ${named}`);
  }

  for (const k of s.unmatchedOverrides ?? []) {
    problems.push(`"models" in ${cfg.path} has an entry for "${k}", which Kronk is not serving`);
  }

  if (s.profiles?.length) {
    out.push('models');
    for (const m of s.profiles) out.push(`  ${m.id}${m.line ? ` — ${m.line}` : ''}`);
  }

  out.push('');
  if (!problems.length) out.push('no problems found');
  else {
    out.push(`${problems.length} ${problems.length === 1 ? 'problem' : 'problems'}`);
    for (const p of problems) out.push(`  - ${p}`);
  }
  return out;
}
