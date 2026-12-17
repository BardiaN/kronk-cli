/* global Response */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distill } from '../src/distill.js';

test('a distilled read_file result tells the model how to get the exact text', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('data: {"choices":[{"delta":{"content":"STATUS: ok"}}]}\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
  try {
    const out = await distill('line\n'.repeat(10), { command: 'read big.js', model: 'm', tool: 'read_file', args: { path: 'big.js' } });
    assert.match(out, /read_file on big\.js again with offset .* and limit/);
    const bash = await distill('line\n'.repeat(10), { command: 'ls', model: 'm', tool: 'bash', args: { cmd: 'ls' } });
    assert.doesNotMatch(bash, /offset/);
  } finally { globalThis.fetch = realFetch; }
});
