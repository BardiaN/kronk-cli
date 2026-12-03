import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { statusReport, suggestKey, unknownKeys, KNOWN_KEYS } from '../src/status.js';
import { parseHooks } from '../src/hooks.js';
import { BUILTINS } from '../src/presets.js';

const base = {
  version: '1.2.3', baseUrl: 'http://localhost:11435/v1', model: 'm/AGENT',
  config: { path: '/h/.kronk-cli.json', state: 'ok', keys: ['model'] },
  hooks: parseHooks(undefined), toolNames: ['bash', 'read_file', 'task'],
};
const text = (s) => statusReport(s).join('\n');

test('a healthy setup shows the basics and no problems', () => {
  const t = text({ ...base, contextFile: 'AGENTS.md' });
  assert.match(t, /kronk-cli 1\.2\.3/);
  assert.match(t, /server +http:\/\/localhost:11435\/v1/);
  assert.match(t, /model +m\/AGENT/);
  assert.match(t, /\.kronk-cli\.json · parsed/);
  assert.match(t, /context +AGENTS\.md/);
  assert.match(t, /no problems found/);
  assert.ok(!t.includes('\u001b'));
});

test('an invalid config file is reported as not active', () => {
  const t = text({ ...base, config: { path: '/x.json', state: 'invalid', keys: [] } });
  assert.match(t, /NOT parsed/);
  assert.match(t, /1 problem/);
});

test('unknown keys are flagged with a suggestion; every known key is accepted', () => {
  assert.deepEqual(unknownKeys(KNOWN_KEYS), []);
  assert.equal(suggestKey('hoooks'), 'hooks');
  assert.equal(suggestKey('zzzzzzzz'), null);
  const t = text({ ...base, config: { ...base.config, keys: ['model', 'hoks', 'zzzzzzzz'] } });
  assert.match(t, /unknown key "hoks".*did you mean "hooks"/);
  assert.match(t, /unknown key "zzzzzzzz"/);
  assert.match(t, /2 problems/);
});

test('dropped hooks and hooks matching no tool are reported', () => {
  const hooks = parseHooks({ pre: [
    { match: 'bash', command: 'true' },
    { match: 'bsah', command: 'true' },
    { match: '(', command: 'true' },
  ], post: [{ match: 'mcp__', command: 'true' }] });
  const t = text({ ...base, hooks });
  assert.match(t, /1 hook entry was dropped/);
  assert.match(t, /pre hook "bsah" matches no tool name/);
  assert.match(t, /post hook "mcp__" matches no tool name/);
  assert.doesNotMatch(t, /pre hook "bash"/);
});

test('a hook matching an MCP tool is fine once that tool is known', () => {
  const hooks = parseHooks({ pre: [{ match: '^nx__', command: 'true' }] });
  assert.match(text({ ...base, hooks }), /matches no tool name/);
  assert.match(text({ ...base, hooks, toolNames: [...base.toolNames, 'nx__run'] }), /no problems found/);
});

test('MCP failures and empty servers are reported', () => {
  const t = text({
    ...base, mcpRequested: true,
    mcpServers: [{ name: 'a', tools: 3 }, { name: 'b', tools: 0 }],
    mcpFailures: [{ name: 'c', error: 'spawn ENOENT' }],
  });
  assert.match(t, /a\(3\) · b\(0\)/);
  assert.match(t, /mcp c failed to connect: spawn ENOENT/);
  assert.match(t, /mcp b connected but exposes no tools/);
});

test('mcp not requested is not a problem', () => {
  assert.match(text(base), /not attached/);
});

test('a sampling override is listed', () => {
  const t = text({ ...base, samplingOverride: [{ param: 'temperature', effective: 0.6, model: 1 }] });
  assert.match(t, /overrides the model's own sampling: temperature 0\.6 \(model recommends 1\)/);
});

test('every config-file key src/config.js reads is in KNOWN_KEYS', () => {
  const src = readFileSync(new URL('../src/config.js', import.meta.url), 'utf8');
  const used = new Set([...src.matchAll(/\bfile\.([A-Za-z_]\w*)|\bfile\[\s*['"]([^'"]+)['"]\s*\]/g)].map((m) => m[1] ?? m[2]));
  assert.ok(used.size > 20, 'the scan found the keys');
  const missing = [...used].filter((k) => !KNOWN_KEYS.includes(k));
  assert.deepEqual(missing, [], 'add new config keys to KNOWN_KEYS in src/status.js');
});

test('the hooks line counts interrupt hooks too', () => {
  const hooks = parseHooks({ pre: [{ match: '.', command: 'a' }], interrupt: [{ command: 'b' }, { command: 'c' }] });
  assert.match(text({ ...base, hooks }), /hooks +1 pre · 0 post · 2 interrupt/);
  assert.match(text(base), /hooks +0 pre · 0 post · 0 interrupt/);
});

test('status is a built-in, so a preset cannot take the name and tab completion offers it', () => {
  assert.ok(BUILTINS.has('status'));
});
